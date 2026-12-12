const express = require('express');
const router = express.Router();
const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);

const adminAuth = require('../middleware/adminAuth');
const User = require('../models/User');
const Vehicle = require('../models/Vehicle');
const Booking = require('../models/Booking');
const Message = require('../models/Message');
const { validateVin } = require('../utils/vinValidation');
const { calculateProcessingFee } = require('../utils/stripeFee');
const {
  sendBookingExtensionEmail,
  sendReservationDatesUpdatedEmail,
  sendEmail,
  sendBookingCancellationEmail,
  sendBookingConfirmationToDriver,
  sendBookingNotificationToHost,
  sendTollChargeToDriver,
  sendTollNotificationToHost,
  sendChargeAddedToDriver,
  sendChargePaymentFailedToDriver,
  sendReturnReminderEmail,
  sendWelcomeEmail,
  sendVehicleListedEmail,
  sendPayoutNotificationEmail,
  sendRegistrationExpirationReminder,
  sendVehiclePausedEmail,
  sendEmailVerificationCode,
  sendRegistrationOtp,
  sendPasswordResetEmail,
  buildGpsLeadersEmailHtml,
  buildTollspotEmailHtml
} = require('../utils/emailService');
const { sendSMS } = require('../utils/smsService');
const { HOLIDAY_TEMPLATES, holidayEmailHtml } = require('../utils/holidayEmails');
const BroadcastTemplate = require('../models/BroadcastTemplate');
const SmsSubscriber = require('../models/SmsSubscriber');
const EmailSuppression = require('../models/EmailSuppression');
const SystemState = require('../models/SystemState');
const CampaignClick = require('../models/CampaignClick');
const InsuranceBillTally = require('../models/InsuranceBillTally');
const { isSuperAdmin } = require('../utils/superAdmin');
const { startRentalCoverage, stopRentalCoverage } = require('../utils/teqmobility');
const { extensionDailyRate } = require('../utils/extensionPricing');
const { previewHostPayout, processWeeklyPayouts } = require('../utils/scheduler');
const clearDrive = require('../utils/clearDrive');
const carrierRouting = require('../utils/carrierRouting');
const rentid = require('../utils/rentid');

// Append an admin action entry to a booking's audit log. Save before
// returning so the entry is persisted even if a later step fails.
async function logAdminAction(booking, admin, action, details = {}) {
  if (!booking.adminActions) booking.adminActions = [];
  booking.adminActions.push({
    admin: admin._id,
    adminEmail: admin.email,
    action,
    details,
    timestamp: new Date()
  });
  await booking.save();
}

// Verify the caller is an admin. Used by the frontend to gate /admin pages.
router.get('/ping', adminAuth, (req, res) => {
  res.json({
    ok: true,
    user: {
      id: req.user._id,
      email: req.user.email,
      firstName: req.user.firstName,
      lastName: req.user.lastName,
      role: req.user.role,
      isSuperAdmin: isSuperAdmin(req.user)
    }
  });
});

// ── ClearDrive (driver verification) — OWNER-ONLY SANDBOX TEST TOOLS ─────────
// These three endpoints let the owner test the ClearDrive integration IN
// ISOLATION — no booking, no payment, no real customer. They ONLY call the
// standalone clearDrive helper (which itself no-ops unless a key is set), and
// touch nothing in the booking/payment/insurance/toll flow.
router.get('/cleardrive/status', adminAuth, (req, res) => {
  if (!isSuperAdmin(req.user)) return res.status(403).json({ message: 'Owner access required.' });
  res.json({ configured: clearDrive.isConfigured(), baseUrl: clearDrive.BASE_URL, flow: clearDrive.DEFAULT_FLOW });
});

// Start a test verification: register a throwaway test applicant, then generate
// the verification URL the owner can open to try the license+selfie flow.
router.post('/cleardrive/test-start', adminAuth, async (req, res) => {
  if (!isSuperAdmin(req.user)) return res.status(403).json({ message: 'Owner access required.' });
  if (!clearDrive.isConfigured()) {
    return res.status(400).json({ message: 'ClearDrive key not set. Add CLEARDRIVE_API_KEY on Render first.' });
  }
  try {
    const b = req.body || {};
    const external_id = `test_${Date.now()}`; // unique so each test is its own applicant
    const created = await clearDrive.createApplicant({
      email: b.email || 'test.driver@rentufs.com',
      firstname: b.firstname || 'Test',
      lastname: b.lastname || 'Driver',
      external_id
    });
    if (!created.success) return res.status(400).json({ message: created.error || 'Could not create test applicant', code: created.code });
    const applicant_id = created.applicant?.id;
    // Which flow to test — Personal finishes in the sandbox (no gig login); Ride
    // Share reaches the gig-connect step. Default to the module default if unset.
    const flow = (b.flow === 'PERSONAL' || b.flow === 'RIDESHARE') ? b.flow : undefined;
    const urlRes = await clearDrive.createVerificationUrl({ applicant_id, flow });
    if (!urlRes.success) return res.status(400).json({ message: urlRes.error || 'Could not create verification URL', code: urlRes.code });
    res.json({ success: true, url: urlRes.url, applicant_id, external_id });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// Check the result of a test verification by its external_id.
router.get('/cleardrive/test-result', adminAuth, async (req, res) => {
  if (!isSuperAdmin(req.user)) return res.status(403).json({ message: 'Owner access required.' });
  if (!clearDrive.isConfigured()) return res.status(400).json({ message: 'ClearDrive key not set.' });
  try {
    const result = await clearDrive.getLatestVerification({ external_id: req.query.external_id });
    if (!result.success) return res.status(400).json({ message: result.error, code: result.code });
    res.json({ success: true, status: result.status, verification: result.verification });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// ── Host payout preview (OWNER-ONLY) ────────────────────────────────────────
// Read-only: shows exactly what a host is currently owed (completed remaining +
// active days served, minus any penalty). NO money moves. Master admin only.
router.get('/hosts/:id/payout-preview', adminAuth, async (req, res) => {
  try {
    if (!isSuperAdmin(req.user)) {
      return res.status(403).json({ message: 'Owner access required.' });
    }
    const preview = await previewHostPayout(req.params.id);
    if (preview.error) {
      return res.status(404).json({ message: preview.error });
    }
    res.json(preview);
  } catch (error) {
    console.error('Host payout preview error:', error.message);
    res.status(500).json({ message: 'Failed to load payout preview', error: error.message });
  }
});

// Read-only MIRROR of what THIS host sees as their weekly pending payout on their
// OWN portal — so the owner can compare it side-by-side with the authoritative
// payout above. Replicates the host portal's pending calculation exactly (which,
// unlike the owner control, does NOT subtract already-paid partials on completed
// bookings, and only lists 'pending'/'eligible' ones). NO money moves — read-only.
router.get('/hosts/:id/portal-payout-view', adminAuth, async (req, res) => {
  try {
    if (!isSuperAdmin(req.user)) {
      return res.status(403).json({ message: 'Owner access required.' });
    }
    const { getBookingSegments, calculateEarningsForDayRange } = require('../utils/earningSegments');
    const host = await User.findById(req.params.id).select('_id');
    if (!host) return res.status(404).json({ message: 'Host not found' });

    const now = new Date();
    const fields = 'reservationId startDate endDate totalDays rentalType pricePerDay pricePerUnit quantity rentalSubtotal hostPlatformFeePerDay hostProcessingFee partialPayoutDaysPaid partialPayoutTotal extensions';
    const [completedBookings, activeBookings] = await Promise.all([
      Booking.find({ host: host._id, status: 'completed', paymentStatus: 'paid', payoutStatus: { $in: ['pending', 'eligible', 'partial'] } })
        .select(fields).populate('vehicle', 'make model year').lean(),
      Booking.find({ host: host._id, status: 'active', paymentStatus: 'paid' })
        .select(fields).populate('vehicle', 'make model year').lean()
    ]);

    const items = [];
    let total = 0;

    // Completed → REMAINING earnings (full segment earnings minus any partial
    // already paid mid-trip), matching the host portal and what will actually be
    // transferred. Trips with no partial are unchanged (already paid = 0).
    for (const b of completedBookings) {
      const segments = getBookingSegments(b);
      const full = segments.reduce((s, seg) => s + seg.earnings, 0);
      const alreadyPaid = b.partialPayoutTotal || 0;
      const remaining = Math.max(0, full - alreadyPaid);
      total += remaining;
      items.push({
        reservationId: b.reservationId || '—',
        vehicle: b.vehicle ? `${b.vehicle.year} ${b.vehicle.make} ${b.vehicle.model}` : 'Vehicle',
        note: alreadyPaid > 0 ? `Remaining ($${alreadyPaid.toFixed(2)} already paid)` : 'Full earnings',
        amount: parseFloat(remaining.toFixed(2))
      });
    }

    // Active → unpaid days served so far.
    for (const b of activeBookings) {
      const startDate = new Date(b.startDate);
      const daysSinceStart = Math.min(b.totalDays || Infinity, Math.floor((now - startDate) / (1000 * 60 * 60 * 24)) + 1);
      const daysAlreadyPaid = b.partialPayoutDaysPaid || 0;
      const unpaidDaysServed = Math.max(0, daysSinceStart - daysAlreadyPaid);
      if (unpaidDaysServed <= 0) continue;
      const segments = getBookingSegments(b);
      const unpaid = calculateEarningsForDayRange(segments, daysAlreadyPaid + 1, daysSinceStart).earnings || 0;
      if (unpaid <= 0) continue;
      total += unpaid;
      items.push({
        reservationId: b.reservationId || '—',
        vehicle: b.vehicle ? `${b.vehicle.year} ${b.vehicle.make} ${b.vehicle.model}` : 'Vehicle',
        note: `${unpaidDaysServed} day(s) served`,
        amount: parseFloat(unpaid.toFixed(2))
      });
    }

    res.json({ total: parseFloat(total.toFixed(2)), items });
  } catch (error) {
    console.error('Host portal payout view error:', error.message);
    res.status(500).json({ message: 'Failed to load host portal payout view', error: error.message });
  }
});

// ── Pay a host now (OWNER-ONLY) ─────────────────────────────────────────────
// Triggers the SAME payout engine as the weekly run, scoped to one host. The
// per-booking payoutStatus tracking guarantees a booking can't be paid twice —
// if the weekly run fires later, it finds nothing owed. Master admin only.
router.post('/hosts/:id/pay-now', adminAuth, async (req, res) => {
  try {
    if (!isSuperAdmin(req.user)) {
      return res.status(403).json({ message: 'Owner access required.' });
    }
    const host = await User.findById(req.params.id);
    if (!host) {
      return res.status(404).json({ message: 'Host not found' });
    }
    if (!host.stripeConnectAccountId || !host.stripeConnectPayoutsEnabled) {
      return res.status(400).json({ message: 'This host is not set up to receive payouts yet (Stripe Connect not enabled).' });
    }
    console.log(`💰 Manual payout triggered by ${req.user.email} for host ${host._id}`);
    const result = await processWeeklyPayouts({ hostId: host._id });
    if (!result.success) {
      return res.status(502).json({ message: result.error || 'Payout failed' });
    }
    res.json({
      success: true,
      hostsProcessed: result.hostsProcessed,
      totalTransferred: result.totalTransferred,
      hostsFailed: result.hostsFailed,
      message: result.hostsProcessed > 0
        ? `Payout sent: $${(result.totalTransferred || 0).toFixed(2)}`
        : 'No eligible earnings to pay right now.'
    });
  } catch (error) {
    console.error('Manual host payout error:', error.message);
    res.status(500).json({ message: 'Failed to run payout', error: error.message });
  }
});

// ── Waive a host's cancellation penalty (OWNER-ONLY) ────────────────────────
// Forgives some or all of a host's outstanding cancellation-penalty balance.
// Reads/writes ONLY the host's cancellationPenaltyBalance — it does NOT touch
// bookings, payments, Stripe charges, insurance, or tolls. Never goes below $0,
// and never waives more than is actually owed. Leaving `amount` blank waives
// the entire balance. Master admin only. NO money is transferred here.
router.post('/hosts/:id/waive-penalty', adminAuth, async (req, res) => {
  try {
    if (!isSuperAdmin(req.user)) {
      return res.status(403).json({ message: 'Owner access required.' });
    }
    const host = await User.findById(req.params.id);
    if (!host) return res.status(404).json({ message: 'Host not found' });

    const current = host.cancellationPenaltyBalance || 0;
    if (current <= 0) {
      return res.status(400).json({ message: 'This host has no outstanding penalty to waive.' });
    }

    // No amount given → waive everything. Otherwise waive exactly what's asked,
    // capped so it can never exceed what's owed or drive the balance negative.
    const raw = req.body.amount;
    let waive = (raw === undefined || raw === null || raw === '') ? current : Number(raw);
    if (isNaN(waive) || waive <= 0) {
      return res.status(400).json({ message: 'Enter a valid dollar amount to waive (or leave blank to waive all).' });
    }
    waive = Math.min(Math.round(waive * 100) / 100, current);
    const newBalance = Math.round((current - waive) * 100) / 100;

    host.cancellationPenaltyBalance = newBalance;
    await host.save();

    console.log(`💚 Penalty waived by ${req.user.email} for host ${host._id}: -$${waive.toFixed(2)} (was $${current.toFixed(2)}, now $${newBalance.toFixed(2)})`);

    res.json({
      success: true,
      waived: waive,
      previousBalance: current,
      newBalance,
      message: `Waived $${waive.toFixed(2)}. Remaining penalty: $${newBalance.toFixed(2)}.`
    });
  } catch (error) {
    console.error('Waive penalty error:', error.message);
    res.status(500).json({ message: 'Failed to waive penalty', error: error.message });
  }
});

// ── Withhold from a host's payout (OWNER-ONLY) ──────────────────────────────
// Adds an amount to the host's held balance — REUSES cancellationPenaltyBalance,
// the exact field the live payout and payout-preview already deduct. So this
// touches NO payout/money-sending code. Writes ONLY that one field; NO money
// moves here (it's netted at payout time) and it's fully reversible with the
// existing "Give back" control. Master admin only.
router.post('/hosts/:id/withhold', adminAuth, async (req, res) => {
  try {
    if (!isSuperAdmin(req.user)) {
      return res.status(403).json({ message: 'Owner access required.' });
    }
    const host = await User.findById(req.params.id);
    if (!host) return res.status(404).json({ message: 'Host not found' });

    const amount = Number(req.body.amount);
    if (isNaN(amount) || amount <= 0) {
      return res.status(400).json({ message: 'Enter a valid dollar amount to withhold.' });
    }
    const add = Math.round(amount * 100) / 100;
    const current = host.cancellationPenaltyBalance || 0;
    const newBalance = Math.round((current + add) * 100) / 100;

    host.cancellationPenaltyBalance = newBalance;
    await host.save();

    console.log(`🔒 Withhold added by ${req.user.email} for host ${host._id}: +$${add.toFixed(2)} (was $${current.toFixed(2)}, now $${newBalance.toFixed(2)})`);

    res.json({
      success: true,
      added: add,
      previousBalance: current,
      newBalance,
      message: `Withheld $${add.toFixed(2)}. Total held from next payout: $${newBalance.toFixed(2)}.`
    });
  } catch (error) {
    console.error('Withhold error:', error.message);
    res.status(500).json({ message: 'Failed to withhold', error: error.message });
  }
});

// ── Automatic late-fee charging switch (OWNER-ONLY) ─────────────────────────
// The master kill switch for automatic late-return charging. Stored in
// SystemState so it flips instantly with no redeploy. Default OFF (safe).
router.get('/late-fee-setting', adminAuth, async (req, res) => {
  try {
    if (!isSuperAdmin(req.user)) {
      return res.status(403).json({ message: 'Owner access required.' });
    }
    const doc = await SystemState.findOne({ key: 'lateFeeCharging' });
    const charging = doc && String(doc.value).toLowerCase() === 'on' ? 'on' : 'off';
    res.json({ charging });
  } catch (error) {
    console.error('Late-fee setting read error:', error.message);
    res.status(500).json({ message: 'Failed to load setting', error: error.message });
  }
});

router.put('/late-fee-setting', adminAuth, async (req, res) => {
  try {
    if (!isSuperAdmin(req.user)) {
      return res.status(403).json({ message: 'Owner access required.' });
    }
    const value = String(req.body.charging).toLowerCase() === 'on' ? 'on' : 'off';
    await SystemState.findOneAndUpdate(
      { key: 'lateFeeCharging' },
      { value, updatedAt: new Date() },
      { upsert: true }
    );
    console.log(`🕓 Automatic late-fee charging switched ${value.toUpperCase()} by ${req.user.email}`);
    res.json({ success: true, charging: value });
  } catch (error) {
    console.error('Late-fee setting update error:', error.message);
    res.status(500).json({ message: 'Failed to update setting', error: error.message });
  }
});

// ── Insurance carrier routing (OWNER-ONLY) ──────────────────────────────────
// Controls which carrier (TeqMobility or Rentid/Vishal) insures a rental, by the
// vehicle's state. Default is OFF — everything stays on TeqMobility, exactly like
// today. See utils/carrierRouting.js for the decision logic.
router.get('/carrier-routing', adminAuth, async (req, res) => {
  try {
    if (!isSuperAdmin(req.user)) return res.status(403).json({ message: 'Owner access required.' });
    const settings = await carrierRouting.getCarrierRoutingSettings();
    res.json({ settings, rentidConfigured: rentid.isConfigured() });
  } catch (error) {
    console.error('Carrier-routing read error:', error.message);
    res.status(500).json({ message: 'Failed to load carrier routing', error: error.message });
  }
});

router.put('/carrier-routing', adminAuth, async (req, res) => {
  try {
    if (!isSuperAdmin(req.user)) return res.status(403).json({ message: 'Owner access required.' });
    const saved = await carrierRouting.saveCarrierRoutingSettings(req.body || {});
    console.log(`🛡️ Carrier routing updated by ${req.user.email}: enabled=${saved.enabled} mode=${saved.mode} teqStates=${saved.teqStates.length} vishalStates=${saved.vishalStates.length}`);
    res.json({ success: true, settings: saved });
  } catch (error) {
    console.error('Carrier-routing update error:', error.message);
    res.status(500).json({ message: 'Failed to update carrier routing', error: error.message });
  }
});

// List Rentid plans + each plan's coverage areas (owner-only). A successful
// response also confirms the Rentid connection (the sandbox key works). GET +
// coverage-areas are never billed.
router.get('/rentid/plans', adminAuth, async (req, res) => {
  try {
    if (!isSuperAdmin(req.user)) return res.status(403).json({ message: 'Owner access required.' });
    if (!rentid.isConfigured()) return res.json({ configured: false, plans: [] });
    const r = await rentid.listPlans();
    if (!r.ok) return res.status(502).json({ configured: true, ok: false, error: r.message });
    const list = (r.data && r.data.data) || [];
    const plans = [];
    for (const p of list) {
      const ca = await rentid.listCoverageAreas(p.id);
      plans.push({
        id: p.id,
        name: p.name,
        usage_types: p.usage_types,
        min_driver_age: p.min_driver_age,
        coverage_areas: (ca.ok && ca.data && ca.data.coverage_areas) || []
      });
    }
    res.json({ configured: true, ok: true, plans });
  } catch (error) {
    console.error('Rentid plans error:', error.message);
    res.status(500).json({ message: 'Failed to load Rentid plans', error: error.message });
  }
});

// Sync Vishal's real covered states from Rentid into the routing settings
// (owner-only). Pulls the chosen plan's coverage areas so the router uses the
// true list, not a guess.
router.post('/carrier-routing/sync-vishal-states', adminAuth, async (req, res) => {
  try {
    if (!isSuperAdmin(req.user)) return res.status(403).json({ message: 'Owner access required.' });
    if (!rentid.isConfigured()) return res.status(400).json({ message: 'Rentid is not configured.' });
    const settings = await carrierRouting.getCarrierRoutingSettings();
    const planId = (req.body && req.body.planId) || settings.vishalPlanId;
    if (!planId) return res.status(400).json({ message: 'No Rentid plan selected.' });
    const ca = await rentid.listCoverageAreas(planId);
    if (!ca.ok) return res.status(502).json({ message: ca.message });
    const vishalStates = (ca.data && ca.data.coverage_areas) || [];
    const saved = await carrierRouting.saveCarrierRoutingSettings({ ...settings, vishalPlanId: planId, vishalStates });
    res.json({ success: true, settings: saved });
  } catch (error) {
    console.error('Sync Vishal states error:', error.message);
    res.status(500).json({ message: 'Failed to sync states', error: error.message });
  }
});

// Owner-only: run a full Rentid SANDBOX coverage cycle end-to-end (create driver
// → create policy → fetch the card → clean up). No real booking, dummy driver,
// nothing stored on any reservation — lets the owner confirm Rentid works.
router.post('/rentid/test-coverage', adminAuth, async (req, res) => {
  try {
    if (!isSuperAdmin(req.user)) return res.status(403).json({ message: 'Owner access required.' });
    if (!rentid.isConfigured()) return res.status(400).json({ message: 'Rentid is not configured (RENTID_API_KEY not set).' });
    const { zoneForState } = require('../utils/vehicleTimezone');
    const settings = await carrierRouting.getCarrierRoutingSettings();
    const planId = (req.body && req.body.planId) || settings.vishalPlanId;
    if (!planId) return res.status(400).json({ message: 'No Rentid plan selected.' });
    const state = String((req.body && req.body.state) || settings.vishalStates[0] || 'CA').toUpperCase();
    const vin = String((req.body && req.body.vin) || '1HGCM82633A004352').toUpperCase();
    const steps = [];

    // 1) Create a dummy test driver (not a real person; not saved anywhere).
    const dres = await rentid.createDriver({
      first_name: 'Insurance', last_name: 'Test', date_of_birth: '1990-01-01',
      license: { number: 'TEST123456', state },
      phone: '+13475550100', email: 'insurance-test@rentufs.com',
      address: { line1: '597 West Side Ave', city: 'Jersey City', state: 'NJ', postal_code: '07304' },
      reference_id: 'test-' + Date.now()
    });
    steps.push({ step: 'Create driver', ok: dres.ok, detail: dres.ok ? dres.data.id : (dres.errorCode || dres.message) });
    if (!dres.ok) return res.json({ ok: false, steps, state, planId });

    // 2) Create a policy = start coverage now.
    const pres = await rentid.createPolicy({
      plan_id: planId, driver_id: dres.data.id,
      vehicle: { vin, year: 2022, make: 'Honda', model: 'Accord' },
      coverage_state: state, timezone: zoneForState(state),
      starts_at: new Date().toISOString(), usage_type: 'personal',
      reference_id: 'test-' + Date.now()
    });
    const policyId = pres.data && pres.data.id;
    const policyStatus = pres.data && pres.data.status;
    steps.push({ step: 'Create policy (start coverage)', ok: pres.ok, detail: pres.ok ? `${policyId} · ${policyStatus}` : (pres.errorCode || pres.message) });

    // 3) Proof of insurance (the renter card) — only while active.
    if (pres.ok && policyId && policyStatus === 'active') {
      const card = await rentid.getProofOfInsurance(policyId);
      steps.push({ step: 'Fetch insurance card', ok: card.ok, detail: card.ok ? `${card.data.mime_type} (${(card.data.content_base64 || '').length} chars)` : card.message });
    }

    // 4) Clean up so nothing lingers in sandbox.
    if (policyId) {
      const clean = policyStatus === 'scheduled' ? await rentid.cancelPolicy(policyId) : await rentid.endPolicy(policyId, {});
      steps.push({ step: policyStatus === 'scheduled' ? 'Cancel policy (cleanup)' : 'End policy (cleanup)', ok: clean.ok, detail: clean.ok ? 'done' : clean.message });
    }

    const allOk = steps.every((s) => s.ok);
    console.log(`🧪 Rentid sandbox test by ${req.user.email}: ok=${allOk} state=${state} plan=${planId}`);
    res.json({ ok: allOk, steps, state, planId });
  } catch (error) {
    console.error('Rentid test-coverage error:', error.message);
    res.status(500).json({ message: 'Rentid test failed', error: error.message });
  }
});

// ── Holiday auto-send switch (OWNER-ONLY) ───────────────────────────────────
// Master ON/OFF for the automatic holiday emails. Default OFF (safe) — while off,
// the scheduler never queries or sends anything. Flips instantly, no redeploy.
router.get('/holiday-autosend-setting', adminAuth, async (req, res) => {
  try {
    if (!isSuperAdmin(req.user)) {
      return res.status(403).json({ message: 'Owner access required.' });
    }
    const doc = await SystemState.findOne({ key: 'holidayAutoSend' });
    // ON by default — only an explicit 'off' disables it.
    const enabled = !(doc && String(doc.value).toLowerCase() === 'off');
    res.json({ enabled });
  } catch (error) {
    console.error('Holiday auto-send setting read error:', error.message);
    res.status(500).json({ message: 'Failed to load setting', error: error.message });
  }
});

router.put('/holiday-autosend-setting', adminAuth, async (req, res) => {
  try {
    if (!isSuperAdmin(req.user)) {
      return res.status(403).json({ message: 'Owner access required.' });
    }
    const value = req.body.enabled === true || String(req.body.enabled).toLowerCase() === 'on' ? 'on' : 'off';
    await SystemState.findOneAndUpdate(
      { key: 'holidayAutoSend' },
      { value, updatedAt: new Date() },
      { upsert: true }
    );
    console.log(`🎉 Holiday auto-send switched ${value.toUpperCase()} by ${req.user.email}`);
    res.json({ success: true, enabled: value === 'on' });
  } catch (error) {
    console.error('Holiday auto-send setting update error:', error.message);
    res.status(500).json({ message: 'Failed to update setting', error: error.message });
  }
});

// ── ClearDrive driver-verification requirement switch (OWNER-ONLY) ──────────
// Master ON/OFF for "drivers must pass ClearDrive to complete a booking".
// Defaults OFF — until the owner flips it on, nothing enforces verification and
// the booking flow is unchanged.
router.get('/cleardrive-verification-setting', adminAuth, async (req, res) => {
  try {
    if (!isSuperAdmin(req.user)) {
      return res.status(403).json({ message: 'Owner access required.' });
    }
    const doc = await SystemState.findOne({ key: 'clearDriveVerification' });
    // OFF by default — only an explicit 'on' enables it.
    const enabled = !!(doc && String(doc.value).toLowerCase() === 'on');
    res.json({ enabled });
  } catch (error) {
    console.error('ClearDrive verification setting read error:', error.message);
    res.status(500).json({ message: 'Failed to load setting', error: error.message });
  }
});

router.put('/cleardrive-verification-setting', adminAuth, async (req, res) => {
  try {
    if (!isSuperAdmin(req.user)) {
      return res.status(403).json({ message: 'Owner access required.' });
    }
    const value = req.body.enabled === true || String(req.body.enabled).toLowerCase() === 'on' ? 'on' : 'off';
    await SystemState.findOneAndUpdate(
      { key: 'clearDriveVerification' },
      { value, updatedAt: new Date() },
      { upsert: true }
    );
    console.log(`🛡️ ClearDrive verification requirement switched ${value.toUpperCase()} by ${req.user.email}`);
    res.json({ success: true, enabled: value === 'on' });
  } catch (error) {
    console.error('ClearDrive verification setting update error:', error.message);
    res.status(500).json({ message: 'Failed to update setting', error: error.message });
  }
});

// ── Two-option Trip Protection switch (OWNER-ONLY) ──────────────────────────
// Master ON/OFF for showing renters BOTH Carshare + RideShare at checkout.
// Defaults OFF — until the owner flips it on, renters see the single "Full
// Coverage" (RideShare) option exactly like today.
router.get('/two-option-insurance-setting', adminAuth, async (req, res) => {
  try {
    if (!isSuperAdmin(req.user)) {
      return res.status(403).json({ message: 'Owner access required.' });
    }
    const doc = await SystemState.findOne({ key: 'twoOptionInsurance' });
    const enabled = !!(doc && String(doc.value).toLowerCase() === 'on');
    res.json({ enabled });
  } catch (error) {
    console.error('Two-option insurance setting read error:', error.message);
    res.status(500).json({ message: 'Failed to load setting', error: error.message });
  }
});

router.put('/two-option-insurance-setting', adminAuth, async (req, res) => {
  try {
    if (!isSuperAdmin(req.user)) {
      return res.status(403).json({ message: 'Owner access required.' });
    }
    const value = req.body.enabled === true || String(req.body.enabled).toLowerCase() === 'on' ? 'on' : 'off';
    await SystemState.findOneAndUpdate(
      { key: 'twoOptionInsurance' },
      { value, updatedAt: new Date() },
      { upsert: true }
    );
    console.log(`🚗 Two-option Trip Protection switched ${value.toUpperCase()} by ${req.user.email}`);
    res.json({ success: true, enabled: value === 'on' });
  } catch (error) {
    console.error('Two-option insurance setting update error:', error.message);
    res.status(500).json({ message: 'Failed to update setting', error: error.message });
  }
});

// ── WELCOME20 first-rental discount switch (OWNER-ONLY) ─────────────────────
// Master ON/OFF for the $20-off-first-rental promo box at checkout. Defaults
// OFF — until the owner flips it on, the promo box never appears and the code
// is "not available", so checkout, pricing, insurance and Stripe are unchanged.
// The $20 comes out of RentUFS revenue only; the host's payout is never reduced.
router.get('/welcome-discount-setting', adminAuth, async (req, res) => {
  try {
    if (!isSuperAdmin(req.user)) {
      return res.status(403).json({ message: 'Owner access required.' });
    }
    const doc = await SystemState.findOne({ key: 'welcomeDiscount' });
    const enabled = !!(doc && String(doc.value).toLowerCase() === 'on');
    res.json({ enabled });
  } catch (error) {
    console.error('Welcome-discount setting read error:', error.message);
    res.status(500).json({ message: 'Failed to load setting', error: error.message });
  }
});

router.put('/welcome-discount-setting', adminAuth, async (req, res) => {
  try {
    if (!isSuperAdmin(req.user)) {
      return res.status(403).json({ message: 'Owner access required.' });
    }
    const value = req.body.enabled === true || String(req.body.enabled).toLowerCase() === 'on' ? 'on' : 'off';
    await SystemState.findOneAndUpdate(
      { key: 'welcomeDiscount' },
      { value, updatedAt: new Date() },
      { upsert: true }
    );
    console.log(`🎟️ WELCOME20 first-rental discount switched ${value.toUpperCase()} by ${req.user.email}`);
    res.json({ success: true, enabled: value === 'on' });
  } catch (error) {
    console.error('Welcome-discount setting update error:', error.message);
    res.status(500).json({ message: 'Failed to update setting', error: error.message });
  }
});

// ── GPS Leaders host-interest tally (OWNER-ONLY) ────────────────────────────
// Read-only: lists the hosts who have clicked through to the GPS Leaders partner
// page from the Integrations tab, so the owner can gauge interest. Nothing here
// touches bookings, insurance, tolls, Stripe, or GPS Leaders itself.
router.get('/gps-leaders-interest', adminAuth, async (req, res) => {
  try {
    if (!isSuperAdmin(req.user)) {
      return res.status(403).json({ message: 'Owner access required.' });
    }
    const users = await User.find({ 'integrations.gpsLeaders.clicked': true })
      .select('firstName lastName email phone integrations.gpsLeaders')
      .sort({ 'integrations.gpsLeaders.lastClickedAt': -1 })
      .lean();

    const rows = users.map((u) => ({
      id: u._id,
      name: `${u.firstName || ''} ${u.lastName || ''}`.trim() || u.email,
      email: u.email,
      phone: u.phone || null,
      clickCount: u.integrations?.gpsLeaders?.clickCount || 0,
      firstClickedAt: u.integrations?.gpsLeaders?.firstClickedAt || null,
      lastClickedAt: u.integrations?.gpsLeaders?.lastClickedAt || null
    }));

    res.json({
      totalHosts: rows.length,
      totalClicks: rows.reduce((s, r) => s + (r.clickCount || 0), 0),
      rows
    });
  } catch (error) {
    console.error('GPS Leaders interest read error:', error.message);
    res.status(500).json({ message: 'Failed to load GPS Leaders interest', error: error.message });
  }
});

// ── Campaign / influencer referrals (OWNER-ONLY) ────────────────────────────
// Read-only. Groups new signups by the campaign tag they arrived with (e.g.
// ?ref=alexprofits from an influencer video), so the owner can measure how many
// signups — and how many actual hosts — each campaign produced. Nothing here
// touches bookings, insurance, tolls, Stripe, payouts, or the salesperson
// commission data; it only reads the campaignReferral label set at signup.
// Friendly display names for campaign tags. Add a new influencer/campaign here
// to show a clean name in the box; any tag NOT listed simply falls back to
// showing its raw tag, so tracking never breaks if a name is missing.
const CAMPAIGN_LABELS = {
  alexprofits: 'Alex Profits',
  hostemail: 'Host Email Blast'
};

router.get('/campaign-referrals', adminAuth, async (req, res) => {
  try {
    if (!isSuperAdmin(req.user)) {
      return res.status(403).json({ message: 'Owner access required.' });
    }
    const users = await User.find({ 'campaignReferral.ref': { $nin: [null, ''] } })
      .select('userType campaignReferral createdAt')
      .lean();

    // Aggregate by campaign tag: total signups, how many became hosts, and the
    // first/last signup dates for that campaign.
    const tally = {};
    for (const u of users) {
      const ref = u.campaignReferral?.ref;
      if (!ref) continue;
      const landed = u.campaignReferral.landedAt || u.createdAt || null;
      const isHost = u.userType === 'host' || u.userType === 'both';
      if (!tally[ref]) {
        tally[ref] = { ref, clicks: 0, signups: 0, hosts: 0, firstAt: landed, lastAt: landed };
      }
      const t = tally[ref];
      t.signups += 1;
      if (isHost) t.hosts += 1;
      if (landed) {
        if (!t.firstAt || new Date(landed) < new Date(t.firstAt)) t.firstAt = landed;
        if (!t.lastAt || new Date(landed) > new Date(t.lastAt)) t.lastAt = landed;
      }
    }

    // Merge in anonymous click counts (reach). A campaign may have clicks but no
    // signups yet — those still show so the owner sees reach before anyone
    // converts. First/last fall back to click dates when there are no signups.
    const clickDocs = await CampaignClick.find({}).lean();
    for (const c of clickDocs) {
      if (!c.ref) continue;
      if (!tally[c.ref]) {
        tally[c.ref] = { ref: c.ref, clicks: 0, signups: 0, hosts: 0, firstAt: c.firstClickAt || null, lastAt: c.lastClickAt || null };
      }
      tally[c.ref].clicks = c.clicks || 0;
      if (!tally[c.ref].firstAt && c.firstClickAt) tally[c.ref].firstAt = c.firstClickAt;
      if (!tally[c.ref].lastAt && c.lastClickAt) tally[c.ref].lastAt = c.lastClickAt;
    }

    // Always show named campaigns (ones in CAMPAIGN_LABELS) even with zero
    // activity, so a set-up campaign like "Alex Profits" stays visible as a
    // placeholder (0 clicks · 0 signups) and fills in as traffic arrives —
    // rather than vanishing when empty.
    for (const ref of Object.keys(CAMPAIGN_LABELS)) {
      if (!tally[ref]) {
        tally[ref] = { ref, clicks: 0, signups: 0, hosts: 0, firstAt: null, lastAt: null };
      }
    }

    const rows = Object.values(tally)
      .map((r) => ({ ...r, label: CAMPAIGN_LABELS[r.ref] || r.ref }))
      .sort((a, b) => (b.signups - a.signups) || (b.clicks - a.clicks));
    res.json({
      totalCampaigns: rows.length,
      totalClicks: rows.reduce((s, r) => s + (r.clicks || 0), 0),
      totalSignups: rows.reduce((s, r) => s + r.signups, 0),
      totalHosts: rows.reduce((s, r) => s + r.hosts, 0),
      rows
    });
  } catch (error) {
    console.error('Campaign referrals read error:', error.message);
    res.status(500).json({ message: 'Failed to load campaign referrals', error: error.message });
  }
});

// ── Insurance bill running tally (OWNER-ONLY) ───────────────────────────────
// A permanent, cross-device record of the TeqMobility weekly bills the owner logs
// from the reconciliation, grouped by month. Pure record-keeping in its own
// collection — it reads/writes ONLY InsuranceBillTally and touches nothing in
// bookings, insurance carriers, Stripe, tolls, or payouts.

// List a month's logged bills + computed month-to-date totals and overstay losses.
router.get('/insurance-tally', adminAuth, async (req, res) => {
  try {
    if (!isSuperAdmin(req.user)) return res.status(403).json({ message: 'Owner access required.' });
    const month = String(req.query.month || '').trim();
    if (!/^\d{4}-\d{2}$/.test(month)) return res.status(400).json({ message: 'Invalid month.' });

    const entries = await InsuranceBillTally.find({ month }).sort({ createdAt: 1 }).lean();

    const totals = entries.reduce((a, e) => {
      a.teqDays += e.teqDays || 0;
      a.yourDays += e.yourDays || 0;
      return a;
    }, { teqDays: 0, yourDays: 0 });
    totals.net = totals.yourDays - totals.teqDays;

    // Cumulative overstay losses = "extra" shortfalls (on the bill, not matched in
    // your tab) summed per driver across all this month's logged bills.
    const lossMap = {};
    entries.forEach((e) => (e.shortfalls || []).forEach((s) => {
      if (s.kind === 'extra' && s.driver) lossMap[s.driver] = (lossMap[s.driver] || 0) + (s.days || 0);
    }));
    const losses = Object.entries(lossMap).map(([driver, days]) => ({ driver, days })).sort((a, b) => b.days - a.days);
    const lossDays = losses.reduce((s, l) => s + l.days, 0);

    res.json({ month, entries, totals, losses, lossDays });
  } catch (error) {
    console.error('Insurance tally read error:', error.message);
    res.status(500).json({ message: 'Failed to load insurance tally', error: error.message });
  }
});

// Add one weekly bill to the running tally.
router.post('/insurance-tally', adminAuth, async (req, res) => {
  try {
    if (!isSuperAdmin(req.user)) return res.status(403).json({ message: 'Owner access required.' });
    const { month, label, teqDays, yourDays, net, shortfalls } = req.body || {};
    if (!/^\d{4}-\d{2}$/.test(String(month || ''))) return res.status(400).json({ message: 'Invalid month.' });

    const cleanShortfalls = Array.isArray(shortfalls)
      ? shortfalls.slice(0, 50).map((s) => ({
          driver: String(s?.driver || '').slice(0, 120),
          days: Number(s?.days) || 0,
          kind: s?.kind === 'matched' ? 'matched' : 'extra'
        }))
      : [];

    const entry = await InsuranceBillTally.create({
      month: String(month),
      label: String(label || '').slice(0, 80),
      teqDays: Number(teqDays) || 0,
      yourDays: Number(yourDays) || 0,
      net: Number(net) || 0,
      shortfalls: cleanShortfalls,
      addedBy: req.user.email || ''
    });
    console.log(`🧾 Insurance tally entry added by ${req.user.email} for ${month} (${entry.label || 'bill'})`);
    res.json({ success: true, id: entry._id });
  } catch (error) {
    console.error('Insurance tally add error:', error.message);
    res.status(500).json({ message: 'Failed to add to tally', error: error.message });
  }
});

// Remove one logged bill (owner mistake / re-do).
router.delete('/insurance-tally/:id', adminAuth, async (req, res) => {
  try {
    if (!isSuperAdmin(req.user)) return res.status(403).json({ message: 'Owner access required.' });
    await InsuranceBillTally.deleteOne({ _id: req.params.id });
    res.json({ success: true });
  } catch (error) {
    console.error('Insurance tally delete error:', error.message);
    res.status(500).json({ message: 'Failed to remove tally entry', error: error.message });
  }
});

// ── Live late-returns list (OWNER-ONLY) ─────────────────────────────────────
// Every currently-overdue active rental across the platform, for the owner's
// Late Returns command center. Read-only. Uses the same lateness math as the
// charging engine so the list and any charge always agree.
router.get('/late-returns', adminAuth, async (req, res) => {
  try {
    // Visible to any admin (staff help chase overdue renters). The list includes
    // charged amounts, but the master auto-charge ON/OFF switch stays owner-only
    // (its own /late-fee-setting endpoints are still gated to the owner).
    const { getLateInfo, isBookingEligible } = require('../utils/lateReturn');
    const now = new Date();
    const bookings = await Booking.find({ status: 'active', paymentStatus: 'paid' })
      .populate('vehicle', 'make model year location')
      .populate('driver', 'firstName lastName phone')
      .populate('host', 'firstName lastName phone');

    const rows = [];
    for (const b of bookings) {
      const info = getLateInfo(b, now);
      if (!info.isLate) continue;
      rows.push({
        id: b._id,
        reservationId: b.reservationId,
        vehicle: b.vehicle ? `${b.vehicle.year} ${b.vehicle.make} ${b.vehicle.model}` : 'Vehicle',
        driver: b.driver ? `${b.driver.firstName || ''} ${b.driver.lastName || ''}`.trim() : '',
        driverPhone: b.driver?.phone || '',
        host: b.host ? `${b.host.firstName || ''} ${b.host.lastName || ''}`.trim() : '',
        hostPhone: b.host?.phone || '',
        returnMoment: info.returnMoment,
        hoursLate: info.hoursLate,
        daysLate: info.daysLate,
        eligible: isBookingEligible(b),                  // subject to automatic charging?
        daysCharged: b.lateFee?.daysCharged || 0,
        totalCharged: b.lateFee?.totalCharged || 0,
        retryCount: b.lateFee?.retryCount || 0,
        nextRetryAt: b.lateFee?.nextRetryAt || null
      });
    }
    rows.sort((a, b) => b.hoursLate - a.hoursLate);
    res.json({ rows, count: rows.length });
  } catch (error) {
    console.error('Late returns list error:', error.message);
    res.status(500).json({ message: 'Failed to load late returns', error: error.message });
  }
});

// ── Monthly late-return tally by host (OWNER-ONLY) ──────────────────────────
// A READ-ONLY report: for a given month, every COMPLETED reservation that was
// returned AFTER its paid return time, tallied per host — i.e. "how many overstay
// insurance days did each host's trips clip this month." Pure read: it never
// charges, writes, or touches Stripe / tolls / insurance coverage. It reuses the
// SAME lateness math as the charging engine (getReturnMoment + "1 day the moment
// they're late, +1 per additional full 24h, zero grace") so the counts always
// agree with what the engine would charge. Bucketed by the ACTUAL return month.
router.get('/late-return-tally', adminAuth, async (req, res) => {
  try {
    if (!isSuperAdmin(req.user)) {
      return res.status(403).json({ message: 'Owner access required.' });
    }
    const { getReturnMoment } = require('../utils/lateReturn');

    // Month window, Eastern-anchored (same convention as the tax export). The
    // query is ?month=YYYY-MM; default is the current month.
    const EST_OFFSET = 5;
    const now = new Date();
    let year = now.getUTCFullYear();
    let monthIdx = now.getUTCMonth(); // 0-based
    const m = /^(\d{4})-(\d{2})$/.exec(String(req.query.month || ''));
    if (m) { year = parseInt(m[1], 10); monthIdx = parseInt(m[2], 10) - 1; }
    const monthStart = new Date(Date.UTC(year, monthIdx, 1, EST_OFFSET, 0, 0, 0));
    const monthEnd = new Date(Date.UTC(year, monthIdx + 1, 1, EST_OFFSET, 0, 0, 0) - 1);

    // Completed bookings whose recorded return timestamp lands in this month.
    // The $or is just an index-friendly prefilter; we re-check the exact return
    // instant in JS below so bucketing is always correct.
    const bookings = await Booking.find({
      status: 'completed',
      $or: [
        { 'returnInspection.completedAt': { $gte: monthStart, $lte: monthEnd } },
        { 'completionInfo.at': { $gte: monthStart, $lte: monthEnd } }
      ]
    })
      .populate('vehicle', 'make model year location')
      .populate('host', 'firstName lastName phone');

    const byHost = {};
    let skippedNoReturn = 0;
    for (const b of bookings) {
      // Ground truth for when the car actually came back: the return-inspection
      // completion stamp, else the completion audit stamp. Without one we cannot
      // measure lateness, so we skip (and count it so the owner knows).
      const actualReturnRaw = b.returnInspection?.completedAt || b.completionInfo?.at;
      if (!actualReturnRaw) { skippedNoReturn++; continue; }
      const actualReturn = new Date(actualReturnRaw);
      if (actualReturn < monthStart || actualReturn > monthEnd) continue; // not this month

      const returnMoment = getReturnMoment(b); // paid/scheduled due (reflects extensions)
      if (!returnMoment) continue;

      const msLate = actualReturn.getTime() - returnMoment.getTime();
      if (msLate <= 0) continue; // returned on time → no clipping

      // SAME model as server/utils/lateFees.js chargesOwed(): one day the moment
      // they're late, then +1 for every additional full 24h the vehicle stayed out.
      const daysLate = Math.floor(msLate / (24 * 3600000));
      const overstayDays = 1 + daysLate;

      const hid = b.host ? String(b.host._id) : 'unknown';
      if (!byHost[hid]) {
        byHost[hid] = {
          hostId: hid,
          host: b.host ? `${b.host.firstName || ''} ${b.host.lastName || ''}`.trim() || 'Host' : 'Unknown host',
          hostPhone: b.host?.phone || '',
          lateReservations: 0,
          overstayDays: 0,
          trips: []
        };
      }
      byHost[hid].lateReservations += 1;
      byHost[hid].overstayDays += overstayDays;
      byHost[hid].trips.push({
        id: b._id,
        reservationId: b.reservationId || '',
        vehicle: b.vehicle ? `${b.vehicle.year} ${b.vehicle.make} ${b.vehicle.model}` : 'Vehicle',
        overstayDays,
        returnMoment,
        actualReturn
      });
    }

    const rows = Object.values(byHost).sort((a, b) => b.overstayDays - a.overstayDays);
    const totalOverstayDays = rows.reduce((s, r) => s + r.overstayDays, 0);
    const totalLateReservations = rows.reduce((s, r) => s + r.lateReservations, 0);

    res.json({
      month: `${year}-${String(monthIdx + 1).padStart(2, '0')}`,
      rows,
      totalOverstayDays,
      totalLateReservations,
      skippedNoReturn
    });
  } catch (error) {
    console.error('Late-return tally error:', error.message);
    res.status(500).json({ message: 'Failed to load late-return tally', error: error.message });
  }
});

// ── Tax / 1099 export (OWNER-ONLY) ──────────────────────────────────────────
// Returns every host's tax info + yearly NET earnings for 1099 filing.
// Restricted to super admins (the platform owner) — enforced here on the server
// AND hidden on the frontend, so regular admins can never see it.
// Includes DEACTIVATED accounts on purpose: a host who deletes/deactivates
// before tax season must still appear so their 1099 can be filed. Net earnings
// use the same segment-based math as the host's own reports & payouts.
router.get('/tax-export', adminAuth, async (req, res) => {
  try {
    if (!isSuperAdmin(req.user)) {
      return res.status(403).json({ message: 'Owner access required.' });
    }

    const { getBookingSegments } = require('../utils/earningSegments');

    // Calendar year range in EST (Jan 1 – Dec 31). Defaults to current year.
    const EST_OFFSET = 5;
    const year = parseInt(req.query.year, 10) || new Date().getFullYear();
    const start = new Date(Date.UTC(year, 0, 1, EST_OFFSET, 0, 0, 0));
    const end = new Date(Date.UTC(year + 1, 0, 1, EST_OFFSET, 0, 0, 0) - 1);

    // All hosts — active AND deactivated (never drop tax data).
    const hosts = await User.find({ userType: { $in: ['host', 'both'] } })
      .select('firstName lastName email phone address accountStatus createdAt hostInfo')
      .lean();

    // All PAID bookings within the year, grouped by host.
    const bookings = await Booking.find({
      paymentStatus: 'paid',
      createdAt: { $gte: start, $lte: end }
    })
      .select('host totalPrice totalDays rentalType rentalSubtotal pricePerDay pricePerUnit quantity hostPlatformFeePerDay hostProcessingFee extensions')
      .lean();

    const byHost = {};
    for (const b of bookings) {
      const hid = String(b.host);
      if (!byHost[hid]) byHost[hid] = { gross: 0, platformFees: 0, stripeFees: 0, net: 0, count: 0 };
      const segments = getBookingSegments(b);
      byHost[hid].gross += segments.reduce((s, seg) => s + seg.rental, 0);
      byHost[hid].platformFees += segments.reduce((s, seg) => s + seg.hostFee, 0);
      byHost[hid].stripeFees += segments.reduce((s, seg) => s + seg.hostProcessingFee, 0);
      byHost[hid].net += segments.reduce((s, seg) => s + seg.earnings, 0);
      byHost[hid].count += 1;
    }

    const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;

    const rows = hosts.map((h) => {
      const hi = h.hostInfo || {};
      const isBusiness = hi.accountType === 'business';
      const legalName = [hi.legalFirstName, hi.legalLastName].filter(Boolean).join(' ').trim();
      const displayName = legalName || `${h.firstName || ''} ${h.lastName || ''}`.trim();
      // Use the legal/business tax address on file; fall back to home address.
      const addr = (isBusiness ? hi.businessAddress : hi.legalAddress) || h.address || {};
      const e = byHost[String(h._id)] || { gross: 0, platformFees: 0, stripeFees: 0, net: 0, count: 0 };
      return {
        id: String(h._id),
        name: displayName || '—',
        businessName: hi.businessName || '',
        accountType: hi.accountType || 'individual',
        taxIdType: isBusiness ? 'EIN' : 'SSN',
        taxIdLast4: hi.taxIdLast4 || '',
        taxIdFull: hi.taxId || '',
        street: addr.street || '',
        city: addr.city || '',
        state: addr.state || '',
        zip: addr.zipCode || '',
        email: h.email || '',
        gross: round2(e.gross),
        platformFees: round2(e.platformFees),
        stripeFees: round2(e.stripeFees),
        netEarnings: round2(e.net),
        bookingCount: e.count,
        accountStatus: h.accountStatus || 'active'
      };
    });

    // Live "currently owed" per host — the upcoming (next-Monday) payout. This is
    // a READ-ONLY mirror of the Owner Payout Control's preview; previewHostPayout
    // moves no money, it only totals what's due. Done in parallel so adding it
    // doesn't serialize one request per host.
    await Promise.all(rows.map(async (r) => {
      try {
        const pv = await previewHostPayout(r.id);
        r.owed = (pv && !pv.error && typeof pv.net === 'number') ? round2(pv.net) : 0;
      } catch (e) {
        r.owed = 0;
      }
    }));
    const totalUpcomingPayout = round2(rows.reduce((s, r) => s + (r.owed || 0), 0));

    // Biggest earners first (most relevant for 1099 thresholds).
    rows.sort((a, b) => b.netEarnings - a.netEarnings);

    res.json({ year, hosts: rows, totalUpcomingPayout });
  } catch (error) {
    console.error('Tax export error:', error);
    res.status(500).json({ message: 'Failed to build tax export', error: error.message });
  }
});

// ── Correct a host's tax ID (SSN/EIN) — OWNER ONLY ──────────────────────────
// For support cases where a host typo'd their (locked) SSN/EIN. Owner-only,
// requires a documentation reason, and archives the previous value to history
// so a change is never lost. Touches ONLY the tax-ID fields — nothing in
// bookings, payouts, insurance, tolls, or Stripe. The host stays locked after.
router.patch('/hosts/:id/tax-id', adminAuth, async (req, res) => {
  try {
    if (!isSuperAdmin(req.user)) {
      return res.status(403).json({ message: 'Owner access required.' });
    }
    const { taxId, reason } = req.body;
    const digits = String(taxId || '').replace(/\D/g, '');
    if (digits.length !== 9) {
      return res.status(400).json({ message: 'Tax ID must be exactly 9 digits (SSN or EIN).' });
    }
    if (!reason || !String(reason).trim()) {
      return res.status(400).json({ message: 'A documentation reason is required to change a tax ID.' });
    }
    const user = await User.findById(req.params.id);
    if (!user || !['host', 'both'].includes(user.userType)) {
      return res.status(404).json({ message: 'Host not found.' });
    }
    if (!user.hostInfo) user.hostInfo = {};

    // Archive the current value (if any) before overwriting it.
    const prev = user.hostInfo.taxId;
    if (prev) {
      if (!Array.isArray(user.hostInfo.taxIdHistory)) user.hostInfo.taxIdHistory = [];
      user.hostInfo.taxIdHistory.push({
        taxId: prev,
        last4: user.hostInfo.taxIdLast4 || prev.replace(/\D/g, '').slice(-4),
        changedAt: new Date(),
        changedBy: req.user.email,
        reason: String(reason).trim()
      });
    }

    user.set('hostInfo.taxId', digits);
    user.set('hostInfo.taxIdLast4', digits.slice(-4));
    user.set('hostInfo.taxIdLocked', true); // stays locked — host still can't self-edit
    await user.save();

    // Audit log — never logs the full SSN/EIN.
    console.log(`🔑 Tax ID corrected by owner ${req.user.email} for host ${user.email}: now ••••${digits.slice(-4)} (reason: ${String(reason).trim().slice(0, 120)})`);

    res.json({ success: true, taxIdLast4: digits.slice(-4), historyCount: (user.hostInfo.taxIdHistory || []).length });
  } catch (error) {
    console.error('Tax ID update error:', error.message);
    res.status(500).json({ message: 'Failed to update tax ID', error: error.message });
  }
});

// Read-only: a host's tax-ID change history (previous values, masked to last 4),
// newest first — who changed it, when, and why. OWNER ONLY.
router.get('/hosts/:id/tax-id-history', adminAuth, async (req, res) => {
  try {
    if (!isSuperAdmin(req.user)) {
      return res.status(403).json({ message: 'Owner access required.' });
    }
    const user = await User.findById(req.params.id).select('hostInfo.taxIdHistory').lean();
    if (!user) return res.status(404).json({ message: 'Host not found.' });
    const history = (user.hostInfo?.taxIdHistory || [])
      .map((h) => ({
        last4: h.last4 || (h.taxId ? String(h.taxId).replace(/\D/g, '').slice(-4) : ''),
        changedAt: h.changedAt || null,
        changedBy: h.changedBy || '',
        reason: h.reason || ''
      }))
      .reverse(); // newest first
    res.json({ history });
  } catch (error) {
    console.error('Tax ID history error:', error.message);
    res.status(500).json({ message: 'Failed to load tax ID history', error: error.message });
  }
});

// ── Insurance Billing (OWNER-ONLY) ──────────────────────────────────────────
// Read-only monthly reconciliation against the TeqMobility insurance invoice.
// For a given month it lists every reservation that had coverage and rolls up
// the total COVERAGE DAYS (split Basic vs Premium) so the owner can match Nick's
// bill line-by-line. Deliberately stores/returns NO rates or dollar amounts —
// rates change, days don't. This endpoint only READS existing bookings; it never
// touches Stripe, TeqMobility, payouts, or any booking record.
router.get('/insurance-billing', adminAuth, async (req, res) => {
  try {
    if (!isSuperAdmin(req.user)) {
      return res.status(403).json({ message: 'Owner access required.' });
    }

    // Month range in EST, same convention as the tax export. Defaults to the
    // current month if the param is missing/invalid.
    const EST_OFFSET = 5;
    let year, month;
    if (/^\d{4}-\d{2}$/.test(req.query.month || '')) {
      const parts = req.query.month.split('-');
      year = parseInt(parts[0], 10);
      month = parseInt(parts[1], 10);
    } else {
      const now = new Date();
      year = now.getFullYear();
      month = now.getMonth() + 1;
    }
    const start = new Date(Date.UTC(year, month - 1, 1, EST_OFFSET, 0, 0, 0));
    const end = new Date(Date.UTC(year, month, 1, EST_OFFSET, 0, 0, 0) - 1);

    // Reservations that (a) started this month, (b) weren't cancelled / abandoned
    // at checkout, and (c) actually had insurance coverage selected. A cancelled
    // reservation never went on rent, so it never costs insurance — excluded.
    // Only count reservations where coverage was ACTUALLY activated through
    // TeqMobility (a coverage record exists). That makes the total equal exactly
    // what the provider can bill — test/refunded/never-activated reservations,
    // where coverage was selected but never turned on, are excluded.
    const bookings = await Booking.find({
      // Any reservation whose trip OVERLAPS this month — not only ones that
      // STARTED in it. A trip spanning two months is picked up by both months so
      // each month can count just its own portion (see coverageDaysInMonth).
      startDate: { $lte: end },
      endDate: { $gte: start },
      status: { $nin: ['cancelled', 'awaiting_payment'] },
      'insurance.type': { $nin: ['none', null] },
      'teqMobility.coverageId': { $exists: true, $ne: null }
    })
      .populate('vehicle', 'make model year location')
      .populate('driver', 'firstName lastName')
      .select('reservationId vehicle driver startDate endDate totalDays insurance teqMobility status')
      .lean();

    // How many of a booking's coverage days actually fall inside THIS month.
    // Coverage runs one day per 24h from pickup — the dates [startDate, endDate).
    // A trip that spans two months contributes only its in-month days to each
    // month, so the months sum to the full trip length and each month lines up
    // with the provider's per-month invoice. (Day counting is otherwise
    // unchanged — the return day still isn't counted; that's a separate item.)
    const coverageDaysInMonth = (b) => {
      const s = new Date(b.startDate);
      const e = new Date(b.endDate);
      let count = 0;
      let guard = 0; // hard stop against any corrupt/runaway date range
      for (let d = new Date(s); d < e && guard < 400; d.setUTCDate(d.getUTCDate() + 1), guard++) {
        if (d.getUTCFullYear() === year && d.getUTCMonth() + 1 === month) count++;
      }
      return count;
    };

    // Split into the two TeqMobility tiers by what the coverage actually included:
    //   Premium = physical-damage coverage (collision/comprehensive) on file
    //   Basic   = liability-only
    const tally = { Basic: { rentals: 0, days: 0 }, Premium: { rentals: 0, days: 0 } };
    const rows = [];
    for (const b of bookings) {
      const days = coverageDaysInMonth(b);
      if (days <= 0) continue; // trip touches the month's edge but has no days inside it
      const cov = b.insurance?.coverage || {};
      const physical = !!(cov.collision || cov.comprehensive);
      const tier = physical ? 'Premium' : 'Basic';
      tally[tier].rentals += 1;
      tally[tier].days += days;
      const v = b.vehicle || {};
      const d = b.driver || {};
      rows.push({
        id: String(b._id),
        reservationId: b.reservationId || '—',
        vehicle: [v.year, v.make, v.model].filter(Boolean).join(' ') || '—',
        driver: [d.firstName, d.lastName].filter(Boolean).join(' ') || '—',
        state: v.location?.state || '',
        tier,
        days,
        startDate: b.startDate,
        endDate: b.endDate,
        status: b.status,
        // Whether coverage was actually activated through TeqMobility (a coverage
        // record exists). Lets the owner see which rows the provider truly turned on.
        activated: !!(b.teqMobility && b.teqMobility.coverageId)
      });
    }

    // Active (still-running) rentals on top, completed ones at the bottom, so the
    // owner sees what's live first. Within each group, keep chronological order by
    // trip start date. Display order only — does not affect day counts or totals.
    rows.sort((a, b) => {
      const aDone = a.status === 'completed' ? 1 : 0;
      const bDone = b.status === 'completed' ? 1 : 0;
      if (aDone !== bDone) return aDone - bDone;
      return new Date(a.startDate) - new Date(b.startDate);
    });

    const summary = [
      { tier: 'Basic', rentals: tally.Basic.rentals, days: tally.Basic.days },
      { tier: 'Premium', rentals: tally.Premium.rentals, days: tally.Premium.days }
    ];
    const totalDays = tally.Basic.days + tally.Premium.days;
    const totalRentals = tally.Basic.rentals + tally.Premium.rentals;

    res.json({
      month: `${year}-${String(month).padStart(2, '0')}`,
      summary,
      totalDays,
      totalRentals,
      rows
    });
  } catch (error) {
    console.error('Insurance billing error:', error);
    res.status(500).json({ message: 'Failed to build insurance billing report', error: error.message });
  }
});

// ── Salespeople list (OWNER-ONLY) ───────────────────────────────────────────
// Returns admins who can be credited as the salesperson that referred a host.
router.get('/salespeople', adminAuth, async (req, res) => {
  try {
    if (!isSuperAdmin(req.user)) {
      return res.status(403).json({ message: 'Owner access required.' });
    }
    const admins = await User.find({ role: 'admin' })
      .select('firstName lastName email')
      .sort({ firstName: 1 })
      .lean();
    res.json(admins.map((a) => ({
      id: String(a._id),
      name: `${a.firstName || ''} ${a.lastName || ''}`.trim() || a.email,
      email: a.email
    })));
  } catch (error) {
    console.error('Salespeople list error:', error.message);
    res.status(500).json({ message: 'Failed to load salespeople', error: error.message });
  }
});

// ── Set a host's referring salesperson (OWNER-ONLY) ─────────────────────────
// Owner-only on purpose: a salesperson must not be able to credit hosts to
// themselves. Pass { referredBy: <adminUserId> } or { referredBy: null } to clear.
router.patch('/users/:id/referred-by', adminAuth, async (req, res) => {
  try {
    if (!isSuperAdmin(req.user)) {
      return res.status(403).json({ message: 'Owner access required.' });
    }
    const { referredBy } = req.body;
    const user = await User.findById(req.params.id);
    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }
    // Validate the salesperson is a real admin (or null to clear).
    if (referredBy) {
      const sp = await User.findById(referredBy).select('role');
      if (!sp || sp.role !== 'admin') {
        return res.status(400).json({ message: 'Referring salesperson must be an admin.' });
      }
    }
    user.referredBy = referredBy || null;
    await user.save();
    console.log(`📣 Referred-by set by ${req.user.email} for host ${user._id}: ${referredBy || 'cleared'}`);
    res.json({ success: true, referredBy: user.referredBy });
  } catch (error) {
    console.error('Set referred-by error:', error.message);
    res.status(500).json({ message: 'Failed to set referring salesperson', error: error.message });
  }
});

// ── Commissions report (OWNER-ONLY) ─────────────────────────────────────────
// For a month, totals booked DAYS of paid (non-cancelled, non-refunded) bookings,
// grouped by the salesperson who referred each booking's host. Days only — the
// owner settles the per-day rate with the salesperson directly.
router.get('/commissions', adminAuth, async (req, res) => {
  try {
    // The owner sees EVERY salesperson. A regular (staff) admin sees ONLY their
    // own commission days — scoped here on the server, so a salesperson can never
    // see anyone else's numbers (and still never sees a dollar rate).
    const ownOnly = !isSuperAdmin(req.user);
    // Month range in EST, same convention as the tax/insurance reports.
    const EST_OFFSET = 5;
    let year, month;
    if (/^\d{4}-\d{2}$/.test(req.query.month || '')) {
      const parts = req.query.month.split('-');
      year = parseInt(parts[0], 10);
      month = parseInt(parts[1], 10);
    } else {
      const now = new Date();
      year = now.getFullYear();
      month = now.getMonth() + 1;
    }
    const start = new Date(Date.UTC(year, month - 1, 1, EST_OFFSET, 0, 0, 0));
    const end = new Date(Date.UTC(year, month, 1, EST_OFFSET, 0, 0, 0) - 1);

    // Hosts that have a referring salesperson set. A staff admin is scoped to
    // only the hosts they personally referred.
    const referredQuery = ownOnly
      ? { referredBy: req.user._id }
      : { referredBy: { $ne: null } };
    const referredHosts = await User.find(referredQuery)
      .select('firstName lastName referredBy')
      .lean();
    if (referredHosts.length === 0) {
      return res.json({ month: `${year}-${String(month).padStart(2, '0')}`, salespeople: [], totalDays: 0 });
    }
    const hostMap = new Map(referredHosts.map((h) => [String(h._id), h]));
    const hostIds = referredHosts.map((h) => h._id);

    // Paid, non-cancelled bookings for those hosts whose trip OVERLAPS this month —
    // not only ones that STARTED in it. A trip spanning two months is picked up by
    // both months so each month is credited just its own portion (see daysInMonth),
    // exactly like the Insurance report. This keeps June days in June and July days
    // in July instead of dumping a whole cross-month trip into its start month.
    const bookings = await Booking.find({
      host: { $in: hostIds },
      startDate: { $lte: end },
      endDate: { $gte: start },
      status: { $nin: ['cancelled', 'awaiting_payment'] },
      paymentStatus: 'paid'
    }).populate('vehicle', 'make model year').select('host vehicle totalDays reservationId startDate endDate status').lean();

    // Commission days that fall inside THIS month for a trip. Mirrors the Insurance
    // report's coverageDaysInMonth exactly: count each day in [startDate, endDate)
    // that lands in the selected month, so a two-month trip splits cleanly and the
    // months sum to the full trip length. Return day isn't counted (same as before).
    const daysInMonth = (b) => {
      const s = new Date(b.startDate);
      const e = new Date(b.endDate);
      let count = 0;
      let guard = 0; // hard stop against any corrupt/runaway date range
      for (let d = new Date(s); d < e && guard < 400; d.setUTCDate(d.getUTCDate() + 1), guard++) {
        if (d.getUTCFullYear() === year && d.getUTCMonth() + 1 === month) count++;
      }
      return count;
    };

    // Salesperson names.
    const salespersonIds = [...new Set(referredHosts.map((h) => String(h.referredBy)))];
    const salespeople = await User.find({ _id: { $in: salespersonIds } }).select('firstName lastName email').lean();
    const spMap = new Map(salespeople.map((s) => [String(s._id), `${s.firstName || ''} ${s.lastName || ''}`.trim() || s.email]));

    // Aggregate: salesperson -> { days, rentals, rows[] }
    const tally = {};
    let grandTotalDays = 0;
    for (const b of bookings) {
      const host = hostMap.get(String(b.host));
      if (!host || !host.referredBy) continue;
      const spId = String(host.referredBy);
      const days = daysInMonth(b);
      if (days <= 0) continue; // trip touches the month's edge but has no days inside it
      if (!tally[spId]) {
        tally[spId] = { salespersonId: spId, salesperson: spMap.get(spId) || 'Unknown', days: 0, rentals: 0, rows: [] };
      }
      tally[spId].days += days;
      tally[spId].rentals += 1;
      grandTotalDays += days;
      const v = b.vehicle || {};
      tally[spId].rows.push({
        reservationId: b.reservationId || '—',
        host: `${host.firstName || ''} ${host.lastName || ''}`.trim(),
        vehicle: [v.year, v.make, v.model].filter(Boolean).join(' ') || '—',
        days,
        startDate: b.startDate,
        endDate: b.endDate,
        status: b.status
      });
    }

    const salespeopleOut = Object.values(tally).sort((a, b) => b.days - a.days);
    salespeopleOut.forEach((sp) => sp.rows.sort((a, b) => new Date(a.startDate) - new Date(b.startDate)));

    res.json({
      month: `${year}-${String(month).padStart(2, '0')}`,
      salespeople: salespeopleOut,
      totalDays: grandTotalDays
    });
  } catch (error) {
    console.error('Commissions report error:', error.message);
    res.status(500).json({ message: 'Failed to build commissions report', error: error.message });
  }
});

// Dashboard stats — counts and totals for the admin landing page.
router.get('/stats', adminAuth, async (req, res) => {
  try {
    // Compute day/week/month boundaries in Eastern time (EST), matching the
    // EST_OFFSET convention already used in reports.js — otherwise the server's
    // UTC clock makes "Today" roll over at 8 PM Eastern instead of midnight.
    const EST_OFFSET = 5; // hours behind UTC
    const now = new Date();
    const nowEST = new Date(now.getTime() - EST_OFFSET * 60 * 60 * 1000);
    // Midnight Eastern today, expressed as a UTC instant (midnight EST = 05:00 UTC)
    const startOfDay = new Date(Date.UTC(nowEST.getUTCFullYear(), nowEST.getUTCMonth(), nowEST.getUTCDate(), EST_OFFSET, 0, 0, 0));
    const startOfWeek = new Date(startOfDay.getTime() - 7 * 24 * 60 * 60 * 1000);
    const startOfMonth = new Date(Date.UTC(nowEST.getUTCFullYear(), nowEST.getUTCMonth(), 1, EST_OFFSET, 0, 0, 0));

    const [
      totalUsers,
      totalDrivers,
      totalHosts,
      totalVehicles,
      activeVehicles,
      totalBookings,
      bookingsToday,
      bookingsThisWeek,
      bookingsThisMonth,
      activeBookings,
      pendingBookings,
      revenueAgg
    ] = await Promise.all([
      User.countDocuments({}),
      User.countDocuments({ userType: { $in: ['driver', 'both'] } }),
      User.countDocuments({ userType: { $in: ['host', 'both'] } }),
      Vehicle.countDocuments({}),
      Vehicle.countDocuments({ availability: true }),
      // Booking counts include ONLY bookings that reached a real, paid state
      // (confirmed / active / completed). This excludes abandoned carts — both
      // 'pending' and 'awaiting_payment' (never-paid) — and 'cancelled', so the
      // metrics reflect bookings someone actually paid for, not carts that were
      // started and never completed. Refunded-but-completed trips still count
      // because they genuinely happened (status stays 'completed').
      Booking.countDocuments({ status: { $in: ['confirmed', 'active', 'completed'] } }),
      Booking.countDocuments({ createdAt: { $gte: startOfDay }, status: { $in: ['confirmed', 'active', 'completed'] } }),
      Booking.countDocuments({ createdAt: { $gte: startOfWeek }, status: { $in: ['confirmed', 'active', 'completed'] } }),
      Booking.countDocuments({ createdAt: { $gte: startOfMonth }, status: { $in: ['confirmed', 'active', 'completed'] } }),
      Booking.countDocuments({ status: 'active' }),
      Booking.countDocuments({ status: 'pending' }),
      Booking.aggregate([
        { $match: { paymentStatus: 'paid' } },
        { $group: { _id: null, total: { $sum: '$totalPrice' }, platformRev: { $sum: '$platformRevenue' } } }
      ])
    ]);

    const totalRevenue = revenueAgg[0]?.total || 0;
    const platformRevenue = revenueAgg[0]?.platformRev || 0;

    // Count currently-overdue active rentals using the SAME lateness math as the
    // Late Returns tab, so the dashboard can flag them at a glance. Read-only —
    // this only counts, it never charges or changes anything.
    let overdueCount = 0;
    try {
      const { getLateInfo } = require('../utils/lateReturn');
      const activeForLate = await Booking.find({ status: 'active', paymentStatus: 'paid' }).populate('vehicle', 'location');
      const nowLate = new Date();
      overdueCount = activeForLate.filter((b) => getLateInfo(b, nowLate).isLate).length;
    } catch (e) { overdueCount = 0; }

    const payload = {
      users: { total: totalUsers, drivers: totalDrivers, hosts: totalHosts },
      vehicles: { total: totalVehicles, active: activeVehicles },
      bookings: {
        total: totalBookings,
        today: bookingsToday,
        thisWeek: bookingsThisWeek,
        thisMonth: bookingsThisMonth,
        active: activeBookings,
        pending: pendingBookings,
        overdue: overdueCount
      }
    };

    // Revenue figures are OWNER-ONLY. Regular (staff) admins never receive these
    // numbers from the server — they aren't just hidden on screen, they're never sent.
    if (isSuperAdmin(req.user)) {
      payload.revenue = { total: totalRevenue, platform: platformRevenue };
    }

    res.json(payload);
  } catch (err) {
    res.status(500).json({ message: 'Failed to load stats', error: err.message });
  }
});

// List bookings with optional search/filter/pagination.
router.get('/bookings', adminAuth, async (req, res) => {
  try {
    const { search = '', status = '', paymentStatus = '', page = 1, limit = 25 } = req.query;
    const filter = {};
    if (status) filter.status = status;
    if (paymentStatus) filter.paymentStatus = paymentStatus;

    let query = Booking.find(filter);

    if (search) {
      const matchingUsers = await User.find({
        $or: [
          { email: { $regex: search, $options: 'i' } },
          { firstName: { $regex: search, $options: 'i' } },
          { lastName: { $regex: search, $options: 'i' } }
        ]
      }).select('_id');
      const userIds = matchingUsers.map((u) => u._id);
      query = Booking.find({
        $and: [
          filter,
          {
            $or: [
              { reservationId: { $regex: search, $options: 'i' } },
              { driver: { $in: userIds } },
              { host: { $in: userIds } }
            ]
          }
        ]
      });
    }

    const skip = (parseInt(page) - 1) * parseInt(limit);
    // Active rentals are ordered by soonest-to-return (endDate ascending) so the
    // cars coming back next sit at the top. Because an extension pushes a
    // booking's endDate later, extended trips automatically fall back into their
    // correct chronological spot. Completed rentals are ordered by most-recently
    // closed first (completionInfo.at desc) so the last reservation closed out
    // sits at the top; older completed ones lacking that stamp fall back to
    // newest-booked. Every other view keeps newest-booked-first.
    const sortSpec = status === 'active'
      ? { endDate: 1 }
      : status === 'completed'
        ? { 'completionInfo.at': -1, createdAt: -1 }
        : { createdAt: -1 };
    const [bookings, total] = await Promise.all([
      query
        .populate('vehicle', 'make model year images')
        .populate('driver', 'email firstName lastName phone')
        .populate('host', 'email firstName lastName phone')
        .sort(sortSpec)
        .skip(skip)
        .limit(parseInt(limit))
        .lean(),
      Booking.countDocuments(query.getFilter())
    ]);

    res.json({ bookings, total, page: parseInt(page), limit: parseInt(limit) });
  } catch (err) {
    res.status(500).json({ message: 'Failed to load bookings', error: err.message });
  }
});

// Get a single booking with full detail.
router.get('/bookings/:id', adminAuth, async (req, res) => {
  try {
    const booking = await Booking.findById(req.params.id)
      .populate('vehicle')
      .populate('driver', '-password')
      .populate('host', '-password');
    if (!booking) return res.status(404).json({ message: 'Booking not found' });

    // Read-only host-charge summary for the admin Pricing view. Aggregates the
    // separate host-added Charge records using the SAME computeBreakdown the
    // settlement uses, so the shown totals match what's actually charged. Fully
    // isolated: only READS Charge amounts, never touches bookings, tolls,
    // insurance, Stripe, or payouts. Wrapped so a failure just omits the summary.
    let hostChargeSummary = null;
    try {
      const Charge = require('../models/Charge');
      const { computeBreakdown } = require('../utils/chargeSettlement');
      const charges = await Charge.find({ booking: booking._id, status: { $ne: 'waived' } }).select('amount status').lean();
      if (charges.length > 0) {
        let driverPaid = 0, hostReceived = 0, platformEarned = 0;
        // Tally collection status so the admin can tell at a glance whether the
        // driver actually paid, vs. a charge still pending or one that failed.
        const statuses = { charged: 0, pending: 0, failed: 0 };
        for (const c of charges) {
          const b = computeBreakdown(c.amount);
          driverPaid += b.gross;
          hostReceived += b.hostPayout;
          platformEarned += b.platformProfit;
          if (c.status === 'charged') statuses.charged += 1;
          else if (c.status === 'failed') statuses.failed += 1;
          else statuses.pending += 1; // 'pending' or any not-yet-charged state
        }
        hostChargeSummary = {
          count: charges.length,
          driverPaid: parseFloat(driverPaid.toFixed(2)),
          hostReceived: parseFloat(hostReceived.toFixed(2)),
          platformEarned: parseFloat(platformEarned.toFixed(2)),
          statuses
        };
      }
    } catch (e) {
      console.warn('Host charge summary skipped:', e.message);
    }

    const out = booking.toObject();
    out.hostChargeSummary = hostChargeSummary;
    res.json(out);
  } catch (err) {
    res.status(500).json({ message: 'Failed to load booking', error: err.message });
  }
});

// Read-only: all chat messages for a booking (admin oversight). Separate from
// the driver/host /messages routes so their behavior is unchanged.
router.get('/bookings/:id/messages', adminAuth, async (req, res) => {
  try {
    const messages = await Message.find({ booking: req.params.id })
      .sort({ createdAt: 1 })
      .populate('sender', 'firstName lastName profileImage')
      .lean();
    res.json({ messages });
  } catch (err) {
    res.status(500).json({ message: 'Failed to load messages', error: err.message });
  }
});

// Change booking status. Admins can override the normal flow.
// ── Record a booking's TeqMobility Coverage ID (OWNER-ONLY) ─────────────────
// Saves the real coverage ID (from TeqMobility's dashboard) onto a booking so it
// reconciles in the insurance billing tab. Writes ONLY this one reference field —
// does NOT call TeqMobility or change the actual policy.
router.patch('/bookings/:id/coverage-id', adminAuth, async (req, res) => {
  try {
    if (!isSuperAdmin(req.user)) {
      return res.status(403).json({ message: 'Owner access required.' });
    }
    const coverageId = String(req.body.coverageId || '').trim();
    if (!coverageId) {
      return res.status(400).json({ message: 'Coverage ID is required.' });
    }
    const booking = await Booking.findById(req.params.id);
    if (!booking) {
      return res.status(404).json({ message: 'Booking not found' });
    }
    await Booking.findByIdAndUpdate(booking._id, { 'teqMobility.coverageId': coverageId });
    console.log(`🛡️ Coverage ID manually recorded by ${req.user.email} for booking ${booking._id}: ${coverageId}`);
    res.json({ success: true, message: 'Coverage ID saved.', coverageId });
  } catch (error) {
    console.error('Set coverage ID error:', error.message);
    res.status(500).json({ message: 'Failed to save coverage ID', error: error.message });
  }
});

router.patch('/bookings/:id/status', adminAuth, async (req, res) => {
  try {
    const { status, paymentStatus, note } = req.body;
    const allowed = ['awaiting_payment', 'pending', 'confirmed', 'active', 'completed', 'cancelled'];
    if (status && !allowed.includes(status)) {
      return res.status(400).json({ message: `Invalid status. Must be one of: ${allowed.join(', ')}` });
    }
    // Payment status is RECORD-ONLY here — it does NOT call Stripe. It's for
    // reflecting a refund already issued in Stripe, or correcting a record. To
    // actually move money, use the /refund route instead.
    const allowedPayments = ['pending', 'paid', 'refunded', 'partial_refund', 'failed', 'expired'];
    if (paymentStatus && !allowedPayments.includes(paymentStatus)) {
      return res.status(400).json({ message: `Invalid payment status. Must be one of: ${allowedPayments.join(', ')}` });
    }
    const booking = await Booking.findById(req.params.id);
    if (!booking) return res.status(404).json({ message: 'Booking not found' });

    const previousStatus = booking.status;
    const previousPayment = booking.paymentStatus;
    if (status) booking.status = status;
    // Stamp who closed it when an admin completes the booking from the panel.
    if (status === 'completed') {
      booking.completionInfo = {
        by: req.user._id,
        byName: `${req.user.firstName || ''} ${req.user.lastName || ''}`.trim() || req.user.email || '',
        role: 'admin',
        method: 'admin_panel',
        at: new Date()
      };
    }
    if (status === 'cancelled') {
      booking.cancelledBy = 'admin';
      booking.cancelledAt = new Date();
      if (note) booking.cancellationReason = note;
    }
    if (paymentStatus) booking.paymentStatus = paymentStatus;
    // Persistent, editable note shown on the booking (not buried in the log).
    if (note !== undefined) booking.adminNote = note;

    await logAdminAction(booking, req.user, 'status_changed', {
      from: previousStatus,
      to: status || previousStatus,
      paymentFrom: previousPayment,
      paymentTo: paymentStatus || previousPayment,
      note: note || null
    });
    res.json({ ok: true, booking });
  } catch (err) {
    res.status(500).json({ message: 'Failed to update status', error: err.message });
  }
});

// Edit booking dates (and recalculate totalDays). Use with care — this does
// not adjust pricing automatically. For paid extensions use /extend below.
router.patch('/bookings/:id/dates', adminAuth, async (req, res) => {
  try {
    const { startDate, endDate, pickupTime, note } = req.body;
    const booking = await Booking.findById(req.params.id)
      .populate('driver', 'firstName lastName email')
      .populate('vehicle', 'make model year');
    if (!booking) return res.status(404).json({ message: 'Booking not found' });

    const previousStart = booking.startDate;
    const previousEnd = booking.endDate;
    const previousPickupTime = booking.pickupTime;
    if (startDate) booking.startDate = new Date(startDate);
    if (endDate) booking.endDate = new Date(endDate);
    // 24-hour rentals: the return time always mirrors the pickup time.
    if (pickupTime) {
      booking.pickupTime = pickupTime;
      booking.dropoffTime = pickupTime;
    }

    const msPerDay = 24 * 60 * 60 * 1000;
    booking.totalDays = Math.max(1, Math.ceil((booking.endDate - booking.startDate) / msPerDay));

    await logAdminAction(booking, req.user, 'dates_changed', {
      previousStart,
      previousEnd,
      previousPickupTime,
      newStart: booking.startDate,
      newEnd: booking.endDate,
      newPickupTime: booking.pickupTime,
      newTotalDays: booking.totalDays,
      note: note || null
    });

    // Notify the driver of the new schedule — best-effort, never blocks the save.
    try {
      await sendReservationDatesUpdatedEmail(booking.driver, booking, booking.vehicle);
    } catch (e) {
      console.error('Dates-updated email failed (non-blocking):', e.message);
    }

    res.json({ ok: true, booking });
  } catch (err) {
    res.status(500).json({ message: 'Failed to update dates', error: err.message });
  }
});

// Admin-initiated booking extension. Default: auto-charge the driver via
// Stripe using their saved payment method. Pass charge=false to skip the
// charge (goodwill credit, manual reconciliation, etc.).
router.post('/bookings/:id/extend', adminAuth, async (req, res) => {
  try {
    const { extensionDays, charge = true, reason } = req.body;
    const days = parseInt(extensionDays, 10);
    if (!days || days < 1 || days > 60) {
      return res.status(400).json({ message: 'extensionDays must be between 1 and 60' });
    }

    const booking = await Booking.findById(req.params.id)
      .populate('vehicle')
      .populate('driver')
      .populate('host', 'firstName lastName email');
    if (!booking) return res.status(404).json({ message: 'Booking not found' });

    // Compute the new end date and extension cost using the same formula
    // as the driver-initiated extension flow.
    const previousEndDate = new Date(booking.endDate);
    const newEndDate = new Date(booking.endDate);
    newEndDate.setDate(newEndDate.getDate() + days);

    // Down-only: never above the agreed rate; follows the host down if lowered.
    const rentalCost = days * extensionDailyRate(booking);
    const platformFee = days * (booking.platformFeePerDay || 1.50);
    const insurance = days * (booking.insurance?.costPerDay || 0);
    const baseTotal = rentalCost + platformFee + insurance;
    const processing = calculateProcessingFee(baseTotal);
    const extensionCost = baseTotal + processing.driverProcessingFee;

    let chargeResult = null;
    let chargeError = null;
    if (charge) {
      const driver = booking.driver;
      const defaultPM = driver?.paymentMethods?.find((pm) => pm.isDefault && pm.stripePaymentMethodId);
      if (!driver?.stripeCustomerId || !defaultPM) {
        chargeError = 'Driver has no saved payment method on file';
      } else {
        try {
          const intent = await stripe.paymentIntents.create({
            amount: Math.round(extensionCost * 100),
            currency: 'usd',
            customer: driver.stripeCustomerId,
            payment_method: defaultPM.stripePaymentMethodId,
            off_session: true,
            confirm: true,
            automatic_payment_methods: { enabled: true, allow_redirects: 'never' },
            metadata: {
              type: 'admin_extension',
              bookingId: String(booking._id),
              reservationId: booking.reservationId || '',
              extensionDays: String(days),
              adminEmail: req.user.email
            },
            description: `Admin extension (${days} day${days !== 1 ? 's' : ''}) on ${booking.reservationId || booking._id}`
          });
          if (intent.status !== 'succeeded') {
            chargeError = `Payment intent status: ${intent.status}`;
          } else {
            chargeResult = { id: intent.id, amount: extensionCost };
          }
        } catch (err) {
          chargeError = err.message || 'Stripe charge failed';
        }
      }
    }

    // If we attempted a charge and it failed, do NOT mutate the booking dates.
    // The admin should see the failure and decide what to do (recover the
    // vehicle, escalate, retry with a different card, etc.).
    if (charge && chargeError) {
      await logAdminAction(booking, req.user, 'charge_failed', {
        extensionDays: days,
        attemptedAmount: extensionCost,
        error: chargeError,
        reason: reason || null
      });
      return res.status(402).json({
        ok: false,
        message: 'Extension charge failed — booking dates NOT updated.',
        error: chargeError,
        attemptedAmount: extensionCost
      });
    }

    // Apply the extension. Mirrors the user-facing /confirm-extension path.
    booking.endDate = newEndDate;
    booking.totalDays = booking.totalDays + days;
    booking.totalPrice = booking.totalPrice + (charge ? extensionCost : 0);
    if (charge) {
      booking.platformFee = (booking.platformFee || 0) + platformFee;
      booking.driverProcessingFee = (booking.driverProcessingFee || 0) + processing.driverProcessingFee;
      booking.hostProcessingFee = (booking.hostProcessingFee || 0) + processing.hostProcessingFee;
      booking.stripeFee = (booking.stripeFee || 0) + processing.stripeFee;
      if (booking.insurance && booking.insurance.totalCost !== undefined) {
        booking.insurance.totalCost = (booking.insurance.totalCost || 0) + insurance;
      }
      const hostFee = days * (booking.hostPlatformFeePerDay || 1.50);
      booking.hostPlatformFee = (booking.hostPlatformFee || 0) + hostFee;
      booking.hostEarnings = (booking.hostEarnings || 0) + rentalCost - hostFee - processing.hostProcessingFee;
      booking.platformRevenue = (booking.platformRevenue || 0) + platformFee + hostFee + insurance;
    }

    if (!booking.extensions) booking.extensions = [];
    booking.extensions.push({
      days,
      cost: charge ? extensionCost : 0,
      rental: charge ? rentalCost : 0,
      rentalType: 'daily',
      platformFee: charge ? platformFee : 0,
      insurance: charge ? insurance : 0,
      processingFee: charge ? processing.driverProcessingFee : 0,
      hostProcessingFee: charge ? processing.hostProcessingFee : 0,
      newEndDate,
      paymentId: chargeResult?.id || null,
      extendedAt: new Date()
    });

    await logAdminAction(booking, req.user, 'extended', {
      extensionDays: days,
      previousEndDate,
      newEndDate,
      charged: !!chargeResult,
      amount: chargeResult?.amount || 0,
      paymentIntentId: chargeResult?.id || null,
      reason: reason || null
    });

    // Notify driver + host that the booking was extended.
    try {
      await sendBookingExtensionEmail(booking.driver, booking.host, booking, booking.vehicle);
    } catch (emailErr) {
      console.error('Admin extension email failed (non-blocking):', emailErr.message);
    }

    res.json({
      ok: true,
      booking,
      charged: !!chargeResult,
      paymentIntentId: chargeResult?.id || null,
      amount: chargeResult?.amount || 0
    });
  } catch (err) {
    console.error('Admin extension error:', err);
    res.status(500).json({ message: 'Failed to extend booking', error: err.message });
  }
});

// Manually charge the driver for an arbitrary amount (late fee, damage,
// extension settlement, etc.). Uses the saved payment method.
router.post('/bookings/:id/charge', adminAuth, async (req, res) => {
  try {
    const { amount, description = 'Manual admin charge' } = req.body;
    const cents = Math.round(Number(amount) * 100);
    if (!cents || cents < 50) {
      return res.status(400).json({ message: 'amount must be at least $0.50' });
    }
    const booking = await Booking.findById(req.params.id).populate('driver');
    if (!booking) return res.status(404).json({ message: 'Booking not found' });

    const driver = booking.driver;
    const defaultPM = driver?.paymentMethods?.find((pm) => pm.isDefault && pm.stripePaymentMethodId);
    if (!driver?.stripeCustomerId || !defaultPM) {
      return res.status(400).json({ message: 'Driver has no saved payment method on file' });
    }

    try {
      const intent = await stripe.paymentIntents.create({
        amount: cents,
        currency: 'usd',
        customer: driver.stripeCustomerId,
        payment_method: defaultPM.stripePaymentMethodId,
        off_session: true,
        confirm: true,
        automatic_payment_methods: { enabled: true, allow_redirects: 'never' },
        metadata: {
          type: 'admin_manual_charge',
          bookingId: String(booking._id),
          reservationId: booking.reservationId || '',
          adminEmail: req.user.email
        },
        description: `${description} (${booking.reservationId || booking._id})`
      });
      if (intent.status !== 'succeeded') {
        await logAdminAction(booking, req.user, 'charge_failed', { amount, description, status: intent.status });
        return res.status(402).json({ ok: false, message: `Status: ${intent.status}` });
      }
      await logAdminAction(booking, req.user, 'charged', { amount, description, paymentIntentId: intent.id });
      res.json({ ok: true, paymentIntentId: intent.id, amount });
    } catch (err) {
      await logAdminAction(booking, req.user, 'charge_failed', { amount, description, error: err.message });
      res.status(402).json({ ok: false, message: err.message });
    }
  } catch (err) {
    res.status(500).json({ message: 'Charge failed', error: err.message });
  }
});

// Issue a refund through Stripe. Pass `amount` (in dollars) for partial refund,
// or omit for a full refund.
router.post('/bookings/:id/refund', adminAuth, async (req, res) => {
  try {
    const { amount, reason = 'requested_by_customer' } = req.body;
    const booking = await Booking.findById(req.params.id);
    if (!booking) return res.status(404).json({ message: 'Booking not found' });
    if (!booking.paymentSessionId) {
      return res.status(400).json({ message: 'No payment session attached to this booking' });
    }

    // paymentSessionId can hold EITHER a Checkout Session id (cs_...) or a
    // PaymentIntent id (pi_...), depending on which payment flow the driver
    // used. Resolve to a PaymentIntent id for both so refunds always work.
    let paymentIntentId;
    if (booking.paymentSessionId.startsWith('pi_')) {
      paymentIntentId = booking.paymentSessionId;
    } else {
      const session = await stripe.checkout.sessions.retrieve(booking.paymentSessionId);
      paymentIntentId = session.payment_intent;
    }
    if (!paymentIntentId) {
      return res.status(400).json({ message: 'Stripe payment intent not found' });
    }

    const refundParams = { payment_intent: paymentIntentId, reason };
    if (amount && Number(amount) > 0) {
      refundParams.amount = Math.round(Number(amount) * 100); // dollars to cents
    }

    const refund = await stripe.refunds.create(refundParams);

    booking.paymentStatus = amount ? 'partial_refund' : 'refunded';
    await logAdminAction(booking, req.user, 'refunded', {
      amount: amount || null,
      reason,
      refundId: refund.id,
      partial: !!amount
    });

    res.json({ ok: true, refund, booking });
  } catch (err) {
    res.status(500).json({ message: 'Refund failed', error: err.message });
  }
});

// List users with optional search/filter/pagination.
router.get('/users', adminAuth, async (req, res) => {
  try {
    const { search = '', userType = '', role = '', accountStatus = '', page = 1, limit = 25 } = req.query;
    const filter = {};
    if (userType) filter.userType = userType;
    if (role) filter.role = role;
    if (accountStatus) filter.accountStatus = accountStatus;
    if (search) {
      // Match a person's own name/email/phone AND their business identity — the
      // LLC/business name, DBA, and legal name a host entered — so typing an LLC
      // like "Safe Wheels Transport" finds the person behind it.
      filter.$or = [
        { email: { $regex: search, $options: 'i' } },
        { firstName: { $regex: search, $options: 'i' } },
        { lastName: { $regex: search, $options: 'i' } },
        { phone: { $regex: search, $options: 'i' } },
        { 'hostInfo.businessName': { $regex: search, $options: 'i' } },
        { 'hostInfo.dba': { $regex: search, $options: 'i' } },
        { 'hostInfo.legalFirstName': { $regex: search, $options: 'i' } },
        { 'hostInfo.legalLastName': { $regex: search, $options: 'i' } }
      ];
    }

    const skip = (parseInt(page) - 1) * parseInt(limit);
    const [users, total] = await Promise.all([
      User.find(filter)
        .select('-password -resetPasswordToken -resetPasswordExpires')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(parseInt(limit))
        .lean(),
      User.countDocuments(filter)
    ]);

    res.json({ users, total, page: parseInt(page), limit: parseInt(limit) });
  } catch (err) {
    res.status(500).json({ message: 'Failed to load users', error: err.message });
  }
});

router.get('/users/:id', adminAuth, async (req, res) => {
  try {
    const user = await User.findById(req.params.id).select('-password').lean();
    if (!user) return res.status(404).json({ message: 'User not found' });
    res.json(user);
  } catch (err) {
    res.status(500).json({ message: 'Failed to load user', error: err.message });
  }
});

// Bookings for a user — as driver AND as host, sorted by most recent first.
router.get('/users/:id/bookings', adminAuth, async (req, res) => {
  try {
    const userId = req.params.id;
    const [asDriver, asHost] = await Promise.all([
      Booking.find({ driver: userId })
        .populate('vehicle', 'make model year images')
        .populate('host', 'firstName lastName email')
        .sort({ createdAt: -1 })
        .limit(100)
        .lean(),
      Booking.find({ host: userId })
        .populate('vehicle', 'make model year images')
        .populate('driver', 'firstName lastName email')
        .sort({ createdAt: -1 })
        .limit(100)
        .lean()
    ]);
    res.json({ asDriver, asHost });
  } catch (err) {
    res.status(500).json({ message: 'Failed to load user bookings', error: err.message });
  }
});

// Vehicles owned by a user (host).
router.get('/users/:id/vehicles', adminAuth, async (req, res) => {
  try {
    const vehicles = await Vehicle.find({ host: req.params.id }).sort({ createdAt: -1 }).lean();
    res.json({ vehicles });
  } catch (err) {
    res.status(500).json({ message: 'Failed to load user vehicles', error: err.message });
  }
});

// Aggregate stats for a user's lifetime activity.
router.get('/users/:id/stats', adminAuth, async (req, res) => {
  try {
    const userId = req.params.id;
    const [driverAgg, hostAgg, vehicleCount] = await Promise.all([
      Booking.aggregate([
        { $match: { driver: new (require('mongoose').Types.ObjectId)(String(userId)), paymentStatus: 'paid' } },
        { $group: { _id: null, count: { $sum: 1 }, totalSpent: { $sum: '$totalPrice' } } }
      ]),
      Booking.aggregate([
        { $match: { host: new (require('mongoose').Types.ObjectId)(String(userId)), paymentStatus: 'paid' } },
        { $group: { _id: null, count: { $sum: 1 }, totalEarned: { $sum: '$hostEarnings' }, grossBookings: { $sum: '$totalPrice' } } }
      ]),
      Vehicle.countDocuments({ host: userId })
    ]);
    res.json({
      asDriver: {
        paidBookings: driverAgg[0]?.count || 0,
        totalSpent: driverAgg[0]?.totalSpent || 0
      },
      asHost: {
        paidBookings: hostAgg[0]?.count || 0,
        totalEarned: hostAgg[0]?.totalEarned || 0,
        grossBookings: hostAgg[0]?.grossBookings || 0,
        vehicleCount
      }
    });
  } catch (err) {
    res.status(500).json({ message: 'Failed to load user stats', error: err.message });
  }
});

// Edit basic user fields. Admins cannot change passwords directly — they
// trigger a reset link instead (separate endpoint).
router.patch('/users/:id', adminAuth, async (req, res) => {
  try {
    // Protect the owner: only a super admin may edit a super admin's account.
    const target = await User.findById(req.params.id).select('email isSuperAdmin');
    if (target && isSuperAdmin(target) && !isSuperAdmin(req.user)) {
      return res.status(403).json({ message: 'You cannot modify the owner account.' });
    }
    const allowedFields = ['firstName', 'lastName', 'email', 'phone', 'userType', 'accountStatus'];
    const updates = {};
    for (const field of allowedFields) {
      if (req.body[field] !== undefined) updates[field] = req.body[field];
    }

    // Custom per-host insurance rate (per day). Empty string / null clears it
    // (host reverts to the platform default). A positive number sets the override.
    if (req.body.customInsuranceRate !== undefined) {
      const raw = req.body.customInsuranceRate;
      if (raw === '' || raw === null) {
        updates['hostInfo.customInsuranceRate'] = null;
      } else {
        const rate = Number(raw);
        if (Number.isNaN(rate) || rate < 0) {
          return res.status(400).json({ message: 'Custom insurance rate must be a positive number' });
        }
        updates['hostInfo.customInsuranceRate'] = rate;
      }
    }

    // Custom per-host Full Coverage rate (per day). Empty/null clears it (host
    // reverts to the standard $33). A positive number sets the negotiated override.
    if (req.body.customFullCoverageRate !== undefined) {
      const raw = req.body.customFullCoverageRate;
      if (raw === '' || raw === null) {
        updates['hostInfo.customFullCoverageRate'] = null;
      } else {
        const rate = Number(raw);
        if (Number.isNaN(rate) || rate < 0) {
          return res.status(400).json({ message: 'Custom Full Coverage rate must be a positive number' });
        }
        updates['hostInfo.customFullCoverageRate'] = rate;
      }
    }

    // Per-host insurance coverage type. Applies to all of the host's vehicles
    // and is passed to TeqMobility when starting coverage.
    if (req.body.coverageType !== undefined) {
      const ct = req.body.coverageType;
      if (ct !== 'FULL_COVERAGE' && ct !== 'LIABILITY') {
        return res.status(400).json({ message: 'Coverage type must be FULL_COVERAGE or LIABILITY' });
      }
      updates['hostInfo.coverageType'] = ct;
    }

    const user = await User.findByIdAndUpdate(req.params.id, updates, { new: true }).select('-password');
    if (!user) return res.status(404).json({ message: 'User not found' });
    res.json(user);
  } catch (err) {
    res.status(500).json({ message: 'Failed to update user', error: err.message });
  }
});

router.post('/users/:id/suspend', adminAuth, async (req, res) => {
  try {
    const user = await User.findById(req.params.id);
    if (!user) return res.status(404).json({ message: 'User not found' });
    if (isSuperAdmin(user) && !isSuperAdmin(req.user)) {
      return res.status(403).json({ message: 'You cannot deactivate the owner account.' });
    }
    user.accountStatus = 'deactivated';
    user.deactivatedAt = new Date();
    await user.save();
    res.json({ ok: true, user });
  } catch (err) {
    res.status(500).json({ message: 'Failed to suspend user', error: err.message });
  }
});

router.post('/users/:id/reactivate', adminAuth, async (req, res) => {
  try {
    const user = await User.findById(req.params.id);
    if (!user) return res.status(404).json({ message: 'User not found' });
    user.accountStatus = 'active';
    user.deactivatedAt = undefined;
    await user.save();
    res.json({ ok: true, user });
  } catch (err) {
    res.status(500).json({ message: 'Failed to reactivate user', error: err.message });
  }
});

router.post('/users/:id/promote', adminAuth, async (req, res) => {
  try {
    if (!isSuperAdmin(req.user)) {
      return res.status(403).json({ message: 'Only the owner can manage admin access.' });
    }
    const user = await User.findById(req.params.id);
    if (!user) return res.status(404).json({ message: 'User not found' });
    user.role = 'admin';
    await user.save();
    res.json({ ok: true, user });
  } catch (err) {
    res.status(500).json({ message: 'Failed to promote user', error: err.message });
  }
});

router.post('/users/:id/demote', adminAuth, async (req, res) => {
  try {
    if (!isSuperAdmin(req.user)) {
      return res.status(403).json({ message: 'Only the owner can manage admin access.' });
    }
    if (String(req.user._id) === String(req.params.id)) {
      return res.status(400).json({ message: 'You cannot demote yourself' });
    }
    const user = await User.findById(req.params.id);
    if (!user) return res.status(404).json({ message: 'User not found' });
    if (isSuperAdmin(user)) {
      return res.status(403).json({ message: 'The owner account cannot be demoted.' });
    }
    user.role = 'user';
    await user.save();
    res.json({ ok: true, user });
  } catch (err) {
    res.status(500).json({ message: 'Failed to demote user', error: err.message });
  }
});

// List vehicles with optional search/filter/pagination.
router.get('/vehicles', adminAuth, async (req, res) => {
  try {
    const { search = '', availability = '', page = 1, limit = 25 } = req.query;
    const filter = {};
    if (availability === 'true') filter.availability = true;
    if (availability === 'false') filter.availability = false;
    if (search) {
      filter.$or = [
        { make: { $regex: search, $options: 'i' } },
        { model: { $regex: search, $options: 'i' } },
        { 'location.city': { $regex: search, $options: 'i' } },
        { 'location.state': { $regex: search, $options: 'i' } }
      ];
    }

    const skip = (parseInt(page) - 1) * parseInt(limit);
    const [vehicles, total] = await Promise.all([
      Vehicle.find(filter)
        .populate('host', 'email firstName lastName')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(parseInt(limit))
        .lean(),
      Vehicle.countDocuments(filter)
    ]);

    res.json({ vehicles, total, page: parseInt(page), limit: parseInt(limit) });
  } catch (err) {
    res.status(500).json({ message: 'Failed to load vehicles', error: err.message });
  }
});

router.patch('/vehicles/:id', adminAuth, async (req, res) => {
  try {
    const allowedFields = ['availability', 'make', 'model', 'year', 'pricePerDay', 'pricePerWeek', 'pricePerMonth'];
    const updates = {};
    for (const field of allowedFields) {
      if (req.body[field] !== undefined) updates[field] = req.body[field];
    }

    // VIN correction is admin-only (hosts can't change it for insurance/legal
    // integrity). Validate the check digit, and never allow a change while the
    // vehicle is on an active rental (it would break the insurance link).
    if (req.body.vin !== undefined) {
      const newVin = String(req.body.vin).toUpperCase().trim();
      const check = validateVin(newVin);
      if (!check.valid) {
        return res.status(400).json({ message: `Invalid VIN: ${check.reason}` });
      }
      const activeRental = await Booking.findOne({ vehicle: req.params.id, status: 'active' });
      if (activeRental) {
        return res.status(409).json({ message: 'Cannot change VIN while this vehicle has an active rental. Wait until the trip is completed.' });
      }
      updates.vin = newVin;
    }

    const vehicle = await Vehicle.findByIdAndUpdate(req.params.id, updates, { new: true });
    if (!vehicle) return res.status(404).json({ message: 'Vehicle not found' });
    res.json(vehicle);
  } catch (err) {
    res.status(500).json({ message: 'Failed to update vehicle', error: err.message });
  }
});

// ===========================================================================
// Broadcast — admin mass email / SMS to platform users (hosts/drivers).
// Additive feature. Does not touch booking, payment, insurance, or any
// existing notification flow. Email goes out via the same SendGrid setup used
// for transactional mail; SMS via the same Twilio setup used for booking
// alerts (and only to users who opted in to texts).
// ===========================================================================

// Build the audience filter from a target keyword.
function broadcastAudienceQuery(target) {
  if (target === 'hosts') return { userType: { $in: ['host', 'both'] } };
  if (target === 'drivers') return { userType: { $in: ['driver', 'both'] } };
  return {}; // 'both' / anything else => everyone
}

// Replace {firstName} with the recipient's first name.
function personalizeBroadcast(text, user) {
  return (text || '').replace(/\{firstName\}/g, (user && user.firstName) || 'there');
}

// Wrap a plain-text broadcast message in simple branded HTML + an unsubscribe
// footer (required for marketing email / keeps SendGrid happy).
function broadcastEmailHtml(messageText, unsubscribeUrl) {
  const safe = String(messageText || '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/\n/g, '<br>');
  const unsub = unsubscribeUrl
    ? `<br><a href="${unsubscribeUrl}" style="color:#064e3b;text-decoration:underline">Unsubscribe from promotional emails</a>`
    : '';
  return `<!DOCTYPE html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head>
  <body style="margin:0;padding:0;background:#eef0f2;font-family:Arial,Helvetica,sans-serif;">
    <div style="max-width:600px;margin:0 auto;padding:20px;">
      <div style="border:3px solid #00FF66;border-radius:8px;overflow:hidden;">
        <div style="background:#000000;padding:26px 20px;text-align:center;">
          <span style="display:inline-block;"><img src="https://app.rentufs.com/rentufs-logo-white.png" alt="RentUFS" height="36" style="height:36px;width:auto;display:block;border:0;"></span>
        </div>
        <div style="background:#f9fafb;padding:30px 28px;color:#333333;font-size:15px;line-height:1.7;">${safe}</div>
        <div style="background:#00FF66;text-align:center;color:#000000;padding:20px;font-size:12px;line-height:1.6;">
          &copy; ${new Date().getFullYear()} RentUFS. All rights reserved.<br>
          597 West Side Ave PMB 194, Jersey City, NJ 07304${unsub}
        </div>
      </div>
    </div>
  </body></html>`;
}

// Pre-designed "Become a Host" pitch email for the sales team to send to
// prospective hosts. Branded, generic (no individual's name so it never needs
// updating when sales staff change), with a Host Guide button + support contact.
function becomeHostEmailHtml(firstName, unsubscribeUrl) {
  const greeting = firstName ? `Hi ${firstName},` : 'Hi,';
  const unsub = unsubscribeUrl
    ? `<br><a href="${unsubscribeUrl}" style="color:#064e3b;text-decoration:underline">Unsubscribe</a>`
    : '';
  const chip = (text) => `<span style="display:inline-block;background:#111111;color:#ffffff;font-size:12.5px;font-weight:700;padding:9px 15px;border-radius:20px;margin:4px;"><span style="color:#00FF66;">&#10003;</span> ${text}</span>`;
  return `<!DOCTYPE html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head>
  <body style="margin:0;padding:0;background:#eef0f2;font-family:Arial,Helvetica,sans-serif;">
    <div style="max-width:600px;margin:0 auto;padding:20px;">
      <div style="border:3px solid #00FF66;border-radius:10px;overflow:hidden;">
        <!-- Hero -->
        <div style="background:#000000;padding:30px 26px 32px;text-align:center;">
          <img src="https://app.rentufs.com/rentufs-logo-white.png" alt="RentUFS" height="36" style="height:36px;width:auto;display:block;margin:0 auto 22px;border:0;">
          <h1 style="color:#ffffff;font-size:30px;line-height:1.18;font-weight:800;margin:0 0 10px;">Your car. Your money. <span style="color:#00FF66;">100% commission-free.</span> 🚗</h1>
          <p style="color:#c9ced6;font-size:14px;margin:0;">Peer-to-peer car sharing — earn from the car you already own.</p>
        </div>
        <!-- Green stat bar -->
        <div style="background:#00FF66;text-align:center;padding:18px 16px;">
          <div style="font-size:19px;color:#042f1f;font-weight:900;">Never a percentage &mdash; <em>just a flat low booking fee.</em></div>
        </div>
        <!-- Body -->
        <div style="background:#ffffff;padding:28px;color:#333333;font-size:15px;line-height:1.7;">
          <p style="margin:0 0 20px;text-align:center;">${greeting} that car sitting in your driveway could be earning you money right now. RentUFS connects it with <strong>verified, insured renters</strong> — you stay in full control.</p>
          <div style="text-align:center;margin:0 0 22px;padding:20px;background:#f0fdf4;border:1px solid #bbf7d0;border-radius:12px;">
            <div style="font-size:44px;font-weight:900;color:#10b981;line-height:1;">100%</div>
            <div style="font-size:13px;color:#166534;font-weight:800;margin-top:6px;letter-spacing:0.3px;">COMMISSION-FREE &mdash; WE NEVER TAKE A PERCENTAGE</div>
          </div>
          <div style="text-align:center;margin:0 0 20px;">
            ${chip('You set the price')}${chip('Insured trips')}${chip('No monthly fees')}${chip('List in minutes')}
          </div>
          <p style="margin:0 0 6px;text-align:center;color:#555555;font-size:14px;">Verified renters. Full control. Real income on your schedule.</p>
          <p style="text-align:center;margin:22px 0 4px;">
            <a href="https://app.rentufs.com/go?ref=hostemail" style="display:inline-block;background:#00FF66;color:#042f1f;font-weight:900;font-size:16px;padding:16px 46px;border-radius:8px;text-decoration:none;">See how it works &rarr;</a>
          </p>
          <p style="margin:18px 0 0;text-align:center;color:#6b7280;font-size:13.5px;line-height:1.6;">Questions or need a hand? Just reply to this email, call or text <a href="tel:+13187368837" style="color:#10b981;font-weight:bold;text-decoration:none;">318-RENT-UFS</a>, or email <a href="mailto:support@rentufs.com" style="color:#10b981;text-decoration:none;">support@rentufs.com</a>.<br><strong style="color:#111827;">&mdash; The RentUFS Team</strong></p>
        </div>
        <!-- Footer -->
        <div style="background:#00FF66;text-align:center;color:#042f1f;padding:18px;font-size:12px;line-height:1.6;">
          &copy; ${new Date().getFullYear()} RentUFS. All rights reserved.<br>
          597 West Side Ave PMB 194, Jersey City, NJ 07304${unsub}
        </div>
      </div>
    </div>
  </body></html>`;
}

// Pre-designed "List Your Car" reminder for hosts who signed up but haven't
// listed a vehicle yet. Branded green/black, upbeat, drives to Add New Vehicle.
function listYourCarEmailHtml(firstName, unsubscribeUrl) {
  const greeting = firstName ? `Hi ${firstName},` : 'Hi there,';
  const unsub = unsubscribeUrl
    ? `<br><a href="${unsubscribeUrl}" style="color:#064e3b;text-decoration:underline">Unsubscribe</a>`
    : '';
  const clientUrl = process.env.CLIENT_URL || 'https://app.rentufs.com';
  return `<!DOCTYPE html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head>
  <body style="margin:0;padding:0;background:#eef0f2;font-family:Arial,Helvetica,sans-serif;">
    <div style="max-width:600px;margin:0 auto;padding:20px;">
      <div style="border:3px solid #00FF66;border-radius:10px;overflow:hidden;">
        <div style="background:#07271a;background-image:repeating-linear-gradient(115deg,rgba(255,255,255,0.045) 0,rgba(255,255,255,0.045) 2px,transparent 2px,transparent 22px),radial-gradient(circle at 30% 20%,rgba(0,255,102,0.18),transparent 55%),linear-gradient(135deg,#0b3b26,#05140d);padding:26px 24px 24px;text-align:center;">
          <img src="https://app.rentufs.com/rentufs-logo-white.png" alt="RentUFS" height="32" style="height:32px;width:auto;display:block;margin:0 auto 14px;border:0;">
          <span style="display:inline-block;background:#04241a;color:#eafff4;font-weight:800;font-size:12px;letter-spacing:1px;padding:7px 15px;border-radius:20px;text-transform:uppercase;">&#9733; Finish your listing &#9733;</span>
          <h1 style="color:#ffffff;font-size:26px;line-height:1.16;font-weight:800;margin:14px 0 0;">There's money in your <span style="color:#baffd8;">driveway.</span></h1>
          <p style="color:#d8ffe9;font-size:14px;margin:10px 0 0;">You're signed up &mdash; list your car and start earning.</p>
          <div style="margin:16px 0 0;">
            <span style="display:inline-block;background:#0c3b26;color:#00FF66;font-size:12px;font-weight:800;padding:7px 12px;border-radius:16px;vertical-align:middle;">&#9989; Signed up</span>
            <span style="display:inline-block;color:#4b5563;font-weight:800;padding:0 4px;vertical-align:middle;">&rarr;</span>
            <span style="display:inline-block;background:#00FF66;color:#042f1f;font-size:12px;font-weight:800;padding:7px 12px;border-radius:16px;vertical-align:middle;">&#128663; List your car</span>
            <span style="display:inline-block;color:#4b5563;font-weight:800;padding:0 4px;vertical-align:middle;">&rarr;</span>
            <span style="display:inline-block;background:#1a1a1a;color:#9ca3af;font-size:12px;font-weight:800;padding:7px 12px;border-radius:16px;vertical-align:middle;">&#128176; Earn</span>
          </div>
        </div>
        <div style="background:#00FF66;text-align:center;padding:14px 16px;">
          <span style="display:block;font-size:17px;color:#042f1f;font-weight:900;">Turn idle time into income.</span>
          <span style="font-size:12.5px;color:#064e3b;font-weight:700;">List in under 2 minutes &mdash; then sit back and earn.</span>
        </div>
        <div style="background:#f9fafb;padding:28px;color:#333333;font-size:15px;line-height:1.7;">
          <p style="margin:0 0 14px;">${greeting}</p>
          <p style="margin:0 0 18px;">You've already signed up as a RentUFS host &mdash; nice work. The only thing standing between your car and <strong>real income</strong> is a quick listing. Here's a 2-minute walkthrough &#128071;</p>
          <a href="https://youtu.be/E94Lx7iVxpo" style="text-decoration:none;display:block;margin:0 0 14px;">
            <div style="position:relative;background:#000;border-radius:12px;overflow:hidden;border:2px solid #00FF66;">
              <img src="https://img.youtube.com/vi/E94Lx7iVxpo/hqdefault.jpg" alt="How to Host Your Car on RentUFS" width="540" style="display:block;width:100%;height:auto;opacity:0.9;border:0;">
              <div style="position:absolute;bottom:10px;left:0;right:0;text-align:center;color:#fff;font-weight:bold;font-size:14px;text-shadow:0 1px 5px rgba(0,0,0,0.9);">&#9654; How to Host Your Car — 2:29</div>
            </div>
          </a>
          <p style="text-align:center;margin:0 0 22px;">
            <a href="https://youtu.be/E94Lx7iVxpo" style="display:inline-block;background:#111111;color:#00FF66;border:2px solid #00FF66;padding:11px 26px;text-decoration:none;border-radius:8px;font-weight:800;font-size:14px;">&#9654; Watch the 2-min video</a>
          </p>
          <div style="text-align:center;margin:0 0 18px;">
            <span style="display:inline-block;background:#111111;color:#ffffff;font-size:12.5px;font-weight:700;padding:10px 15px;border-radius:22px;margin:5px;">&#128663; Vehicle inventory</span>
            <span style="display:inline-block;background:#111111;color:#ffffff;font-size:12.5px;font-weight:700;padding:10px 15px;border-radius:22px;margin:5px;">&#128737;&#65039; Insured every trip</span><br>
            <span style="display:inline-block;background:#111111;color:#ffffff;font-size:12.5px;font-weight:700;padding:10px 15px;border-radius:22px;margin:5px;">&#128739;&#65039; Tolls handled</span>
            <span style="display:inline-block;background:#111111;color:#ffffff;font-size:12.5px;font-weight:700;padding:10px 15px;border-radius:22px;margin:5px;">&#128181; Weekly payouts</span>
          </div>
          <p style="margin:0 0 6px;text-align:center;color:#555555;font-size:14px;">Add your car's details and a few photos &mdash; and you're open for bookings.</p>
          <p style="text-align:center;margin:22px 0 4px;">
            <a href="${clientUrl}/host/add-vehicle" style="display:inline-block;background:#00FF66;color:#042f1f;padding:16px 40px;text-decoration:none;border-radius:8px;font-weight:900;font-size:16px;">List Your Car &rarr;</a>
          </p>
          <p style="margin:18px 0 0;text-align:center;color:#6b7280;font-size:13.5px;line-height:1.6;">Questions or need a hand? Just reply to this email, call or text <a href="tel:+13187368837" style="color:#10b981;font-weight:bold;text-decoration:none;">318-RENT-UFS</a>, or email <a href="mailto:support@rentufs.com" style="color:#10b981;text-decoration:none;">support@rentufs.com</a>.<br><strong style="color:#111827;">&mdash; The RentUFS Team</strong></p>
        </div>
        <div style="background:#00FF66;text-align:center;color:#000000;padding:20px;font-size:12px;line-height:1.6;">
          &copy; ${new Date().getFullYear()} RentUFS. All rights reserved.<br>
          597 West Side Ave PMB 194, Jersey City, NJ 07304${unsub}
        </div>
      </div>
    </div>
  </body></html>`;
}

// Pre-designed "How to Host" video guide — branded email with a clickable video
// thumbnail that opens YouTube. This is the one pre-designed template that also
// has an SMS companion (a short text + the video link), handled in /broadcast.
function hostVideoEmailHtml(firstName, unsubscribeUrl) {
  const greeting = firstName ? `Hi ${firstName},` : 'Hi there,';
  const unsub = unsubscribeUrl
    ? `<br><a href="${unsubscribeUrl}" style="color:#064e3b;text-decoration:underline">Unsubscribe</a>`
    : '';
  const clientUrl = process.env.CLIENT_URL || 'https://app.rentufs.com';
  const videoUrl = 'https://youtu.be/E94Lx7iVxpo';
  const thumb = 'https://img.youtube.com/vi/E94Lx7iVxpo/hqdefault.jpg';
  return `<!DOCTYPE html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head>
  <body style="margin:0;padding:0;background:#eef0f2;font-family:Arial,Helvetica,sans-serif;">
    <div style="max-width:600px;margin:0 auto;padding:20px;">
      <div style="border:3px solid #00FF66;border-radius:8px;overflow:hidden;">
        <div style="background:#000000;padding:26px 20px 10px;text-align:center;">
          <span style="display:inline-block;"><img src="https://app.rentufs.com/rentufs-logo-white.png" alt="RentUFS" height="36" style="height:36px;width:auto;display:block;border:0;"></span>
        </div>
        <div style="background:#000000;padding:0 20px 22px;text-align:center;">
          <span style="display:inline-block;background:#00FF66;color:#000000;font-weight:bold;font-size:13px;letter-spacing:1px;padding:6px 16px;border-radius:20px;">🎥 WATCH: HOW TO HOST</span>
        </div>
        <div style="background:#f9fafb;padding:30px 28px;color:#333333;font-size:15px;line-height:1.7;">
          <p style="margin:0 0 14px;font-size:1.35rem;font-weight:bold;color:#111827;">See how to start earning in under 3 minutes</p>
          <p style="margin:0 0 14px;">${greeting}</p>
          <p style="margin:0 0 18px;">New to hosting? We put together a quick video that walks you through exactly how to list your car and start earning on RentUFS — <strong>100% commission-free, just a flat low booking fee.</strong></p>
          <a href="${videoUrl}" style="text-decoration:none;display:block;margin:0 0 22px;">
            <div style="background:#000;border-radius:10px;overflow:hidden;border:2px solid #00FF66;">
              <img src="${thumb}" alt="How to Host Your Car on RentUFS" width="540" style="display:block;width:100%;height:auto;">
            </div>
          </a>
          <p style="margin:0 0 8px;font-weight:bold;color:#111827;">A few reasons hosts love it:</p>
          <ul style="margin:0 0 18px;padding-left:20px;">
            <li style="margin-bottom:6px;">🛡️ Every rental <strong>backed by RentUFS insurance</strong></li>
            <li style="margin-bottom:6px;">🛣️ <strong>Tolls handled automatically</strong> — renters pay their own, and you're reimbursed</li>
            <li style="margin-bottom:6px;">📱 <strong>Manage everything</strong> from your Host Dashboard</li>
          </ul>
          <p style="text-align:center;margin:24px 0;">
            <a href="${videoUrl}" style="display:inline-block;background:#000000;color:#00FF66;border:2px solid #00FF66;padding:13px 30px;text-decoration:none;border-radius:6px;font-weight:bold;font-size:15px;">&#9654; Watch the Video</a>
            <br><br>
            <a href="${clientUrl}/host/add-vehicle" style="display:inline-block;background:#10b981;color:#ffffff;padding:13px 34px;text-decoration:none;border-radius:6px;font-weight:bold;font-size:15px;">List Your Car &rarr;</a>
          </p>
          <p style="margin:0;">Questions or need a hand? Just reply, call or text <a href="tel:+13187368837" style="color:#10b981;text-decoration:none;">318-RENT-UFS</a>, or email <a href="mailto:support@rentufs.com" style="color:#10b981;text-decoration:none;">support@rentufs.com</a> — we've got you.</p>
          <p style="margin:16px 0 0;">Let's get you rolling,<br>The RentUFS Team</p>
        </div>
        <div style="background:#00FF66;text-align:center;color:#000000;padding:20px;font-size:12px;line-height:1.6;">
          &copy; ${new Date().getFullYear()} RentUFS. All rights reserved.<br>
          597 West Side Ave PMB 194, Jersey City, NJ 07304${unsub}
        </div>
      </div>
    </div>
  </body></html>`;
}

// Pre-designed holiday greeting — Fourth of July. Warm, festive (red/white/blue),
// no hard sell; goes to everyone (hosts + drivers).
function julyFourthEmailHtml(firstName, unsubscribeUrl) {
  const greeting = firstName ? `Hi ${firstName},` : 'Hi there,';
  const unsub = unsubscribeUrl
    ? `<br><a href="${unsubscribeUrl}" style="color:#ffffff;text-decoration:underline;opacity:0.85">Unsubscribe</a>`
    : '';
  const clientUrl = process.env.CLIENT_URL || 'https://app.rentufs.com';
  return `<!DOCTYPE html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head>
  <body style="margin:0;padding:0;background:#eef0f2;font-family:Arial,Helvetica,sans-serif;">
    <div style="max-width:600px;margin:0 auto;padding:20px;">
      <div style="border-radius:10px;overflow:hidden;border:3px solid #00FF66;">
        <!-- RentUFS logo header (black) -->
        <div style="background:#000000;padding:22px 20px;text-align:center;">
          <span style="display:inline-block;"><img src="${clientUrl}/rentufs-logo-white.png" alt="RentUFS" height="36" style="height:36px;width:auto;display:block;border:0;"></span>
        </div>
        <!-- flag motif: navy star canton + red/white stripes -->
        <div style="background:#0A3161;">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;">
            <tr>
              <td width="42%" style="height:128px;text-align:center;vertical-align:middle;color:#ffffff;font-size:17px;letter-spacing:4px;line-height:1.5;">&#9733; &#9733; &#9733;<br>&#9733; &#9733;<br>&#9733; &#9733; &#9733;<br>&#9733; &#9733;</td>
              <td width="58%" style="padding:0;">
                <div style="height:21px;background:#BF0A30;"></div>
                <div style="height:21px;background:#ffffff;"></div>
                <div style="height:22px;background:#BF0A30;"></div>
                <div style="height:21px;background:#ffffff;"></div>
                <div style="height:21px;background:#BF0A30;"></div>
                <div style="height:22px;background:#ffffff;"></div>
              </td>
            </tr>
          </table>
        </div>
        <div style="height:4px;background:#ffffff;line-height:4px;font-size:0;">&nbsp;</div>
        <!-- fireworks headline banner (hosted image; dark-red fallback if images are off) -->
        <div style="background:#6d0620;text-align:center;line-height:0;">
          <img src="${clientUrl}/holiday/july4-fireworks.png" width="600" alt="Happy Independence Day — Land of the Free, Road Trip Ready" style="display:block;width:100%;height:auto;border:0;">
        </div>
        <div style="height:3px;background:#0A3161;line-height:3px;font-size:0;">&nbsp;</div>
        <!-- body -->
        <div style="background:#ffffff;padding:32px 30px;color:#333333;font-size:15px;line-height:1.75;">
          <p style="margin:0 0 16px;">${greeting}</p>
          <p style="margin:0 0 16px;">As the fireworks light up the sky tonight, all of us at RentUFS just want to pause and say thank you.</p>
          <p style="margin:0 0 16px;">The Fourth of July is so much more than a day off. It's a celebration of freedom, of the people and sacrifices that made it possible, and of the simple moments we get to share with the ones we love &mdash; backyard barbecues, long drives to family, and the kind of memories that stick with us for a lifetime.</p>
          <p style="margin:0 0 16px;">This weekend, as so many of us hit the open road to be with family and friends, we're honored to play a small part in getting you there safely. Wherever the journey takes you, RentUFS is proud to be along for the ride. 🚗</p>
          <p style="margin:0 0 22px;">From our family to yours &mdash; thank you for being part of the RentUFS community. Have a safe, happy, and meaningful Independence Day.</p>
          <p style="text-align:center;margin:4px 0 22px;">
            <a href="${clientUrl}/marketplace" style="display:inline-block;background:#BF0A30;color:#ffffff;border:3px solid #0A3161;padding:13px 32px;text-decoration:none;border-radius:6px;font-weight:bold;">&#9733; Find Your Ride &rarr;</a>
          </p>
          <p style="margin:0;">With gratitude,<br>The RentUFS Team</p>
        </div>
        <!-- RentUFS footer (black) -->
        <div style="background:#000000;text-align:center;color:#ffffff;padding:18px;font-size:12px;line-height:1.6;">
          &copy; ${new Date().getFullYear()} RentUFS. All rights reserved.<br>
          597 West Side Ave PMB 194, Jersey City, NJ 07304${unsub}
        </div>
      </div>
    </div>
  </body></html>`;
}

// Pre-designed "Grab the Keys" driver email — the everyday, fun pitch dispatch
// can send to drivers to get them booking a car. City-skyline banner (hosted
// image so it renders in every inbox, incl. Gmail), 🚗 RENTUFS 🚗, warm intro,
// feature tiles, and a "Find My Ride" button to the marketplace.
function grabTheKeysEmailHtml(firstName, unsubscribeUrl) {
  const greeting = firstName ? `Hey ${firstName}, 👋` : 'Hey there, 👋';
  const unsub = unsubscribeUrl
    ? `<br><a href="${unsubscribeUrl}" style="color:#064e3b;text-decoration:underline">Unsubscribe</a>`
    : '';
  const clientUrl = process.env.CLIENT_URL || 'https://app.rentufs.com';
  const tile = (emoji, title, sub, bg, br) =>
    `<td width="50%" style="background:${bg};border:1px solid ${br};border-radius:12px;padding:16px;text-align:center;color:#111827;">
       <div style="font-size:1.8rem;line-height:1;margin-bottom:6px;">${emoji}</div>
       <div style="font-weight:bold;font-size:.95rem;">${title}</div>
       <div style="color:#6b7280;font-size:.8rem;margin-top:3px;">${sub}</div>
     </td>`;
  return `<!DOCTYPE html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head>
  <body style="margin:0;padding:0;background:#eef0f2;font-family:Arial,Helvetica,sans-serif;">
    <div style="max-width:600px;margin:0 auto;padding:20px;">
      <div style="border-radius:14px;overflow:hidden;border:3px solid #00FF66;">
        <!-- HERO -->
        <div style="background:#050d09;text-align:center;">
          <img src="${clientUrl}/holiday/grab-keys-skyline.png" width="600" alt="" style="display:block;width:100%;height:auto;border:0;">
          <div style="padding:8px 24px 28px;background:#050d09;">
            <div style="white-space:nowrap;">
              <span style="font-size:26px;vertical-align:middle;">🚗</span>
              <span style="display:inline-block;vertical-align:middle;margin:0 8px;"><img src="https://app.rentufs.com/rentufs-logo-white.png" alt="RentUFS" height="34" style="height:34px;width:auto;display:block;border:0;"></span>
              <span style="font-size:26px;vertical-align:middle;">🚗</span>
            </div>
            <div style="font-size:1.9rem;font-weight:900;color:#ffffff;line-height:1.15;margin-top:14px;">Grab the keys. <span style="color:#00FF66;">Go somewhere.</span> 🔑</div>
            <div style="display:inline-block;background:rgba(0,255,102,.15);border:1px solid #00FF66;color:#00FF66;font-size:12px;font-weight:bold;letter-spacing:1px;padding:7px 16px;border-radius:999px;margin-top:14px;text-transform:uppercase;">Hundreds of cars near you</div>
          </div>
        </div>
        <!-- BODY -->
        <div style="background:#ffffff;padding:28px 26px 8px;color:#374151;font-size:15px;line-height:1.7;">
          <p style="margin:0 0 14px;font-size:1.05rem;color:#111827;">${greeting}</p>
          <p style="margin:0 0 22px;">Whether you're visiting family, meeting up with friends, running errands across town, or just taking a <strong style="color:#059669;">joyride to clear your head</strong> — RentUFS is here to help. There's a car waiting near you, ready whenever you are.</p>
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:separate;border-spacing:10px;">
            <tr>
              ${tile('🚙','Every ride imaginable','Sedans, SUVs, trucks, luxury &amp; electric','#f0fdf4','#bbf7d0')}
              ${tile('⚡','Booked in minutes','Find one nearby &amp; roll out','#eff6ff','#bfdbfe')}
            </tr>
            <tr>
              ${tile('🛡️','Always insured','Every trip covered — just drive','#fef2f2','#fecaca')}
              ${tile('💸','Prices that win','Real local cars, real good rates','#fffbeb','#fde68a')}
            </tr>
          </table>
          <p style="text-align:center;margin:28px 0 16px;">
            <a href="${clientUrl}/marketplace" style="display:inline-block;background:#00FF66;color:#000000;padding:16px 44px;text-decoration:none;border-radius:999px;font-weight:900;font-size:18px;">🔑 Find My Ride &rarr;</a>
          </p>
          <p style="text-align:center;margin:0 0 22px;color:#6b7280;font-size:14px;">Life's short. The tank's full. <span style="color:#059669;font-weight:bold;">Let's go.</span> 🌎</p>
        </div>
        <div style="background:#ffffff;padding:0 26px 22px;color:#6b7280;font-size:13px;line-height:1.7;border-top:1px solid #f3f4f6;">
          <p style="margin:16px 0 0;">Questions? Reply anytime or call/text <a href="tel:+13187368837" style="color:#059669;font-weight:bold;text-decoration:none;">318-RENT-UFS</a> — we've got you. See you on the road! 🏁</p>
        </div>
        <div style="background:#00FF66;text-align:center;color:#000000;padding:18px;font-size:12px;line-height:1.6;">
          &copy; ${new Date().getFullYear()} RentUFS. All rights reserved.<br>
          597 West Side Ave PMB 194, Jersey City, NJ 07304${unsub}
        </div>
      </div>
    </div>
  </body></html>`;
}

// Preview how many people a target audience would reach on each channel.
router.get('/broadcast/preview', adminAuth, async (req, res) => {
  try {
    // "Text sign-ups" — people who opted in via the keyword flow (text-only).
    if (req.query.audience === 'sms-subscribers') {
      const smsCount = await SmsSubscriber.countDocuments({ optedIn: true });
      return res.json({ total: smsCount, emailCount: 0, smsCount });
    }
    const query = { ...broadcastAudienceQuery(req.query.audience), accountStatus: { $ne: 'deactivated' } };
    const users = await User.find(query).select('email phone smsConsent emailOptOut').lean();
    const emailCount = users.filter(u => u.email && !u.emailOptOut).length;
    const smsCount = users.filter(u => u.phone && u.smsConsent && u.smsConsent.granted).length;
    res.json({ total: users.length, emailCount, smsCount });
  } catch (error) {
    console.error('❌ Broadcast preview error:', error.message);
    res.status(500).json({ message: 'Failed to load preview', error: error.message });
  }
});

// Send a broadcast. channel: 'email' | 'sms' | 'both'; audience: 'hosts' | 'drivers' | 'both'.
router.post('/broadcast', adminAuth, async (req, res) => {
  try {
    const { channel, audience, subject, message, design } = req.body;
    const isHostPitch = design === 'become_host';
    const isListCar = design === 'list_car';
    const isJulyFourth = design === 'july_fourth';
    const isHostVideo = design === 'host_video';
    const isGrabKeys = design === 'grab_keys';
    const isGpsLeaders = design === 'gps_leaders';
    const isTollspot = design === 'tollspot';
    const holiday = HOLIDAY_TEMPLATES[design] || null;
    const isPreDesigned = isHostPitch || isListCar || isJulyFourth || isHostVideo || isGrabKeys || isGpsLeaders || isTollspot || !!holiday;
    const preDesignedHtml = (fn, unsub) =>
      holiday ? holidayEmailHtml(holiday, fn, unsub)
      : isJulyFourth ? julyFourthEmailHtml(fn, unsub)
      : isListCar ? listYourCarEmailHtml(fn, unsub)
      : isHostVideo ? hostVideoEmailHtml(fn, unsub)
      : isGrabKeys ? grabTheKeysEmailHtml(fn, unsub)
      : isGpsLeaders ? buildGpsLeadersEmailHtml(fn, unsub)
      : isTollspot ? buildTollspotEmailHtml(fn, unsub)
      : becomeHostEmailHtml(fn, unsub);
    // The "How to Host" video template is the only pre-designed email that also
    // sends by SMS — a short text with the video link.
    const videoSmsBody = (fn) => `Hey ${fn || 'there'}, here's how to start earning on RentUFS in under 3 min (commission-free — low flat fee): https://youtu.be/E94Lx7iVxpo`;
    if (!isPreDesigned && (!message || !message.trim())) {
      return res.status(400).json({ message: 'Message is required.' });
    }
    if (!['email', 'sms', 'both'].includes(channel)) {
      return res.status(400).json({ message: 'Please choose a valid channel.' });
    }

    const doEmail = channel === 'email' || channel === 'both';
    // Pre-designed HTML templates are email-only (SMS can't render HTML) — EXCEPT
    // the "How to Host" video template, which has a plain-text SMS companion.
    const doSms = (channel === 'sms' || channel === 'both') && (!isPreDesigned || isHostVideo);

    const emailSubject = (subject && subject.trim())
      ? subject.trim()
      : (isJulyFourth ? 'Happy 4th of July from RentUFS! 🇺🇸'
        : isListCar ? 'Your car\'s ready to earn — finish your listing 🚗'
        : isHostVideo ? '🎥 How to host your car on RentUFS (2-min guide)'
        : isGrabKeys ? '🔑 Grab the keys — your next ride is waiting 🚗💨'
        : isGpsLeaders ? '🛰️ Protect your car — GPS Leaders, $129 with no monthly fee'
        : isTollspot ? '🛣️ Stop paying for your renters\' tolls'
        : holiday ? holiday.subject
        : isHostPitch ? 'List your car on RentUFS — 100% commission-free 🚗'
        : 'A message from RentUFS');

    // Public base URL — used to build unsubscribe links for both prospects
    // (no account) and registered users.
    const proto = req.headers['x-forwarded-proto'] || req.protocol;
    const host = req.headers['x-forwarded-host'] || req.get('host');
    const base = `${proto}://${host}`;

    // "Specific people" — send only to the exact emails / phone numbers entered
    // (also used to test to yourself). These recipients have no account, so the
    // unsubscribe link is email-based (CAN-SPAM requires every send to have one).
    if (audience === 'specific') {
      const raw = String(req.body.recipients || '');
      const tokens = raw.split(/[\s,;]+/).map(t => t.trim()).filter(Boolean);
      const emails = tokens.filter(t => t.includes('@'));
      const phones = tokens.filter(t => !t.includes('@'));
      const r = { audience: tokens.length, emailSent: 0, emailFailed: 0, emailSkipped: 0, smsSent: 0, smsFailed: 0, smsSkipped: 0 };
      if (doEmail) {
        for (const email of emails) {
          const lower = email.toLowerCase();
          // Skip anyone who has already unsubscribed.
          const suppressed = await EmailSuppression.findOne({ email: lower }).lean();
          if (suppressed) { r.emailSkipped++; continue; }
          try {
            const unsubscribeUrl = `${base}/api/users/unsubscribe-email/${Buffer.from(lower).toString('base64url')}`;
            await sendEmail({
              to: email,
              subject: emailSubject,
              tracking: true, // marketing broadcast — enable open/click tracking
              html: isPreDesigned
                ? preDesignedHtml('', unsubscribeUrl)
                : broadcastEmailHtml(personalizeBroadcast(message, {}), unsubscribeUrl)
            });
            r.emailSent++;
          } catch (e) { r.emailFailed++; }
        }
      }
      if (doSms) {
        for (const phone of phones) {
          try {
            await sendSMS(phone, isHostVideo ? videoSmsBody('') : personalizeBroadcast(message, {}));
            r.smsSent++;
          } catch (e) { r.smsFailed++; }
        }
      }
      console.log(`📣 Broadcast (specific) by ${req.user.email}:`, r);
      return res.json({ ok: true, results: r });
    }

    // "Text sign-ups" — opted-in keyword subscribers. Text-only audience.
    if (audience === 'sms-subscribers') {
      const subs = await SmsSubscriber.find({ optedIn: true }).select('phone').lean();
      const r = { audience: subs.length, emailSent: 0, emailFailed: 0, emailSkipped: 0, smsSent: 0, smsFailed: 0, smsSkipped: 0 };
      if (doSms) {
        for (const s of subs) {
          if (!s.phone) { r.smsSkipped++; continue; }
          try {
            await sendSMS(s.phone, isHostVideo ? videoSmsBody('') : personalizeBroadcast(message, {}));
            r.smsSent++;
          } catch (e) { r.smsFailed++; }
        }
      }
      console.log(`📣 Broadcast (sms-subscribers) by ${req.user.email}:`, r);
      return res.json({ ok: true, results: r });
    }

    const query = { ...broadcastAudienceQuery(audience), accountStatus: { $ne: 'deactivated' } };
    const users = await User.find(query)
      .select('firstName email phone userType smsConsent emailOptOut')
      .lean();

    const results = {
      audience: users.length,
      emailSent: 0, emailFailed: 0, emailSkipped: 0,
      smsSent: 0, smsFailed: 0, smsSkipped: 0
    };

    for (const u of users) {
      if (doEmail) {
        if (!u.email || u.emailOptOut) {
          results.emailSkipped++;
        } else {
          try {
            const unsubscribeUrl = `${base}/api/users/unsubscribe/${u._id}`;
            await sendEmail({
              to: u.email,
              subject: emailSubject,
              tracking: true, // marketing broadcast — enable open/click tracking
              html: isPreDesigned
                ? preDesignedHtml(u.firstName, unsubscribeUrl)
                : broadcastEmailHtml(personalizeBroadcast(message, u), unsubscribeUrl)
            });
            results.emailSent++;
          } catch (e) {
            results.emailFailed++;
          }
        }
      }
      if (doSms) {
        if (!u.phone || !(u.smsConsent && u.smsConsent.granted)) {
          results.smsSkipped++;
        } else {
          try {
            await sendSMS(u.phone, isHostVideo ? videoSmsBody(u.firstName) : personalizeBroadcast(message, u));
            results.smsSent++;
          } catch (e) {
            results.smsFailed++;
          }
        }
      }
    }

    console.log(`📣 Broadcast by ${req.user.email}: channel=${channel} audience=${audience} ->`, results);
    res.json({ ok: true, results });
  } catch (error) {
    console.error('❌ Broadcast error:', error.message);
    res.status(500).json({ message: 'Failed to send broadcast', error: error.message });
  }
});

// Build realistic dummy data so any transactional template can be previewed
// without a real booking. All emails go to the address the admin enters.
function mockEmailData(toEmail) {
  const now = new Date();
  const later = new Date(now.getTime() + 24 * 60 * 60 * 1000);
  const vehicle = {
    _id: '000000000000000000000000',
    year: 2023, make: 'BMW', model: '530i', type: 'sedan',
    transmission: 'automatic', seats: 5,
    location: { address: '123 Main St', city: 'Jersey City', state: 'NJ', zipCode: '07304' },
    images: [], pricePerDay: 50
  };
  const driver = {
    _id: '000000000000000000000001', firstName: 'Test', lastName: 'Driver',
    email: toEmail, phone: '3475551234', dateOfBirth: new Date('1990-01-01'),
    driverLicense: { licenseNumber: 'D1234567', state: 'NJ', expirationDate: new Date('2030-01-01') },
    address: { street: '1 Test Rd', city: 'Jersey City', state: 'NJ', zipCode: '07304' }
  };
  const host = {
    _id: '000000000000000000000002', firstName: 'Test', lastName: 'Host',
    email: toEmail, phone: '3475555678'
  };
  const booking = {
    _id: '000000000000000000000003', reservationId: 'RUFS-TEST',
    startDate: now, endDate: later, totalDays: 1, rentalType: 'daily',
    pickupTime: '10:00', dropoffTime: '10:00', totalPrice: 36.18,
    paymentStatus: 'refunded',
    insurance: { type: 'rideshare', price: 25, coverage: 'Ride Share Coverage' },
    platformFee: 1.5, platformFeePerDay: 1.5, driverProcessingFee: 1.2,
    extensions: [{ days: 2, rental: 100 }]
  };
  return { vehicle, driver, host, booking };
}

// Send a test copy of a transactional email template to a chosen address, so
// admins can preview how each one looks. Uses dummy data — no real booking.
router.post('/email-test', adminAuth, async (req, res) => {
  try {
    const to = String(req.body.to || req.user.email || '').trim();
    const template = String(req.body.template || 'cancellation');
    if (!to || !to.includes('@')) {
      return res.status(400).json({ message: 'Enter a valid email address.' });
    }
    const { vehicle, driver, host, booking } = mockEmailData(to);

    let result;
    switch (template) {
      case 'cancellation':
        result = await sendBookingCancellationEmail(driver, host, booking, vehicle, 'Test cancellation reason');
        break;
      case 'booking_driver':
        result = await sendBookingConfirmationToDriver(driver, booking, vehicle, host);
        break;
      case 'booking_host':
        result = await sendBookingNotificationToHost(host, booking, vehicle, driver);
        break;
      case 'extension':
        result = await sendBookingExtensionEmail(driver, host, booking, vehicle);
        break;
      case 'toll':
        result = await sendTollChargeToDriver(driver, booking, vehicle,
          { amount: 5, exitTime: new Date(), exitLocation: 'NJ Turnpike Exit 14', agency: 'NJTA' },
          { totalTolls: 1, driverTollTotal: 5.5 });
        break;
      case 'charge':
        result = await sendChargeAddedToDriver(driver, host, booking, vehicle,
          { amount: 25, chargeType: 'parking_ticket', description: 'Test parking ticket', proofImage: '', scheduledChargeAt: new Date(Date.now() + 3 * 24 * 60 * 60 * 1000) });
        break;
      case 'reminder':
        result = await sendReturnReminderEmail(driver, booking, vehicle, host);
        break;
      case 'toll_host':
        result = await sendTollNotificationToHost(host, booking, vehicle, driver,
          { totalTolls: 1, driverTollTotal: 5.5, hostTollTotal: 5 });
        break;
      case 'payment_failed':
        result = await sendChargePaymentFailedToDriver(driver, booking,
          { amount: 25, chargeType: 'parking_ticket' }, 3, 3);
        break;
      case 'welcome':
        result = await sendWelcomeEmail({ email: to, firstName: 'Test', userType: 'host' });
        break;
      case 'vehicle_listed':
        result = await sendVehicleListedEmail({ email: to, firstName: 'Test' }, vehicle);
        break;
      case 'payout':
        result = await sendPayoutNotificationEmail(host,
          { totalAmount: 142.50, bookings: [{ reservationId: 'RUFS-TEST', vehicle: '2023 BMW 530i', amount: 142.50 }] });
        break;
      case 'registration':
        result = await sendRegistrationExpirationReminder(host,
          { ...vehicle, vin: 'WBA13BJ02PCM91747', registrationExpiration: new Date(Date.now() + 15 * 24 * 60 * 60 * 1000) });
        break;
      case 'vehicle_paused':
        result = await sendVehiclePausedEmail(host,
          { ...vehicle, registrationExpiration: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000) });
        break;
      case 'email_verify':
        result = await sendEmailVerificationCode(to, 'Test', '123456');
        break;
      case 'otp':
        result = await sendRegistrationOtp(to, '123456');
        break;
      case 'password_reset':
        result = await sendPasswordResetEmail({ email: to, firstName: 'Test' }, 'test-reset-token-abc123');
        break;
      case 'become_host':
        result = await sendEmail({
          to,
          subject: 'List your car on RentUFS — 100% commission-free 🚗',
          html: becomeHostEmailHtml('', null)
        });
        break;
      case 'list_car':
        result = await sendEmail({
          to,
          subject: 'Your car\'s ready to earn — finish your listing 🚗',
          html: listYourCarEmailHtml('', null)
        });
        break;
      case 'host_video':
        result = await sendEmail({
          to,
          subject: '🎥 How to host your car on RentUFS (2-min guide)',
          html: hostVideoEmailHtml('', null)
        });
        break;
      case 'july_fourth':
        result = await sendEmail({
          to,
          subject: 'Happy 4th of July from RentUFS! 🇺🇸',
          html: julyFourthEmailHtml('', null)
        });
        break;
      default:
        if (HOLIDAY_TEMPLATES[template]) {
          const cfg = HOLIDAY_TEMPLATES[template];
          result = await sendEmail({ to, subject: cfg.subject, html: holidayEmailHtml(cfg, '', null) });
          break;
        }
        return res.status(400).json({ message: 'Unknown template.' });
    }
    console.log(`📧 Test email (${template}) sent to ${to} by ${req.user.email}`);
    res.json({ ok: true, result });
  } catch (error) {
    console.error('❌ Test email error:', error.message);
    res.status(500).json({ message: 'Failed to send test email', error: error.message });
  }
});

// Diagnostic: attempt TeqMobility on-rent coverage with a TEST driver to check
// whether insurance is working — WITHOUT creating a real reservation, booking,
// or charging any customer. Owner (super admin) only.
//
// SAFE & ISOLATED: does not create a Booking, does not touch payments/Stripe,
// tolls, or the live booking flow. It only calls TeqMobility's API directly with
// dummy data and immediately cancels any coverage that starts. The only external
// effect is a coverage attempt on TeqMobility's side (the point of the test).
// NOTE: a *successful* start may incur a charge from TeqMobility.
// List registered vehicles (VIN + state) for the insurance-test picker. Owner only.
router.get('/insurance-test/vehicles', adminAuth, async (req, res) => {
  try {
    if (!isSuperAdmin(req.user)) {
      return res.status(403).json({ message: 'Only the owner can do this.' });
    }
    const vehicles = await Vehicle.find({ vin: { $exists: true, $ne: null } })
      .select('vin year make model location.state')
      .lean();
    res.json(vehicles.map(v => ({
      vin: v.vin,
      label: `${v.year} ${v.make} ${v.model}`,
      state: v.location?.state || '—'
    })));
  } catch (error) {
    res.status(500).json({ message: 'Failed to load vehicles', error: error.message });
  }
});

router.post('/insurance-test', adminAuth, async (req, res) => {
  try {
    if (!isSuperAdmin(req.user)) {
      return res.status(403).json({ message: 'Only the owner can run the insurance test.' });
    }

    // Pick a real registered vehicle (optionally by VIN) and its host.
    const vinFilter = req.body.vin
      ? { vin: String(req.body.vin).trim().toUpperCase() }
      : { vin: { $exists: true, $ne: null } };
    const vehicle = await Vehicle.findOne(vinFilter).populate('host');
    if (!vehicle || !vehicle.vin) {
      return res.status(400).json({ message: 'No registered vehicle with a VIN found to test with.' });
    }
    if (!vehicle.host) {
      return res.status(400).json({ message: 'That vehicle has no host on file.' });
    }

    // Dummy test driver — not a real person, nothing is saved anywhere.
    const driver = {
      firstName: 'Insurance', lastName: 'Test',
      email: 'insurance-test@rentufs.com', phone: '3475550100',
      dateOfBirth: new Date('1990-01-01'),
      driverLicense: { licenseNumber: 'TEST123456', state: 'NJ', expirationDate: new Date('2030-01-01') },
      address: { street: '597 West Side Ave', city: 'Jersey City', state: 'NJ', zipCode: '07304' }
    };
    const booking = { _id: 'insurance-test-' + Date.now(), insurance: { type: 'rideshare' } };

    // Ensure a clean pickup address so the test reaches the actual coverage
    // check (some vehicles have a missing/ZIP+4 zip TeqMobility rejects). This
    // only affects the in-memory copy used for the test — nothing is saved.
    if (!vehicle.location) vehicle.location = {};
    vehicle.location.zipCode = String(vehicle.location.zipCode || '').replace(/\D/g, '').slice(0, 5) || '07304';
    if (!vehicle.location.city) vehicle.location.city = 'Jersey City';
    if (!vehicle.location.state) vehicle.location.state = 'NJ';
    if (!vehicle.location.address) vehicle.location.address = '597 West Side Ave';

    const result = await startRentalCoverage(vehicle.host, driver, vehicle, booking);

    // If coverage actually started, cancel it immediately to minimize any charge.
    let cancelled = false;
    if (result.success) {
      try {
        await stopRentalCoverage({ coverageId: result.coverageId, vin: vehicle.vin });
        cancelled = true;
      } catch (e) { /* best-effort cancel */ }
    }

    console.log(`🧪 Insurance test by ${req.user.email}: success=${result.success} vin=${vehicle.vin} cancelled=${cancelled}`);
    res.json({
      ok: true,
      started: !!result.success,
      cancelled,
      cardUrl: result.cardUrl || null,
      coverageId: result.coverageId || null,
      error: result.success ? null : (result.error || result.reason || 'Coverage did not start'),
      vehicle: `${vehicle.year} ${vehicle.make} ${vehicle.model}`,
      vin: vehicle.vin
    });
  } catch (error) {
    console.error('❌ Insurance test error:', error.message);
    res.status(500).json({ message: 'Insurance test failed', error: error.message });
  }
});

// Saved templates (admin convenience).
router.get('/broadcast/templates', adminAuth, async (req, res) => {
  try {
    const templates = await BroadcastTemplate.find().sort({ createdAt: -1 }).lean();
    res.json(templates);
  } catch (error) {
    res.status(500).json({ message: 'Failed to load templates', error: error.message });
  }
});

router.post('/broadcast/templates', adminAuth, async (req, res) => {
  try {
    const { name, channel, subject, message } = req.body;
    if (!name || !name.trim() || !message || !message.trim()) {
      return res.status(400).json({ message: 'Template name and message are required.' });
    }
    const tpl = await BroadcastTemplate.create({
      name: name.trim(),
      channel: ['email', 'sms', 'both'].includes(channel) ? channel : 'both',
      subject: subject || '',
      message,
      createdBy: req.user._id
    });
    res.json(tpl);
  } catch (error) {
    res.status(500).json({ message: 'Failed to save template', error: error.message });
  }
});

router.delete('/broadcast/templates/:id', adminAuth, async (req, res) => {
  try {
    await BroadcastTemplate.findByIdAndDelete(req.params.id);
    res.json({ ok: true });
  } catch (error) {
    res.status(500).json({ message: 'Failed to delete template', error: error.message });
  }
});

// ── Fleet market value (owner-only) ─────────────────────────────────────────
// READ-ONLY aggregation of the host-entered `vehicleValue` for the self-insurance
// analysis. It only reads and sums an existing field — it writes nothing and
// touches no bookings, payments, coverage, tolls, or payouts.
//
// "Max exposure" = the most WE would pay on a single total loss, i.e. the car's
// value minus the host's deductible (the host eats the first $HOST_DEDUCTIBLE).
// Per band we report the worst case = priciest car in that band − deductible.
const FLEET_HOST_DEDUCTIBLE = 3500;
router.get('/fleet-value', adminAuth, async (req, res) => {
  if (!isSuperAdmin(req.user)) return res.status(403).json({ message: 'Owner access required.' });
  try {
    const vehicles = await Vehicle.find({}, 'make model year vehicleValue odometer host bookingProvider')
      .populate('host', 'firstName lastName')
      .lean();
    const withValue = vehicles.filter((v) => Number(v.vehicleValue) > 0);
    const values = withValue.map((v) => Number(v.vehicleValue));
    const count = values.length;
    const totalValue = values.reduce((a, b) => a + b, 0);
    const avg = count ? Math.round(totalValue / count) : 0;
    const sorted = [...values].sort((a, b) => a - b);
    const median = !count ? 0
      : (count % 2 ? sorted[(count - 1) / 2]
        : Math.round((sorted[count / 2 - 1] + sorted[count / 2]) / 2));
    const carLabel = (v) => (v ? `${v.year || ''} ${v.make || ''} ${v.model || ''}`.trim() : '—');
    const hostName = (v) => (v && v.host ? `${v.host.firstName || ''} ${v.host.lastName || ''}`.trim() || '—' : '—');
    const providerOf = (v) => (v && v.bookingProvider === 'wheelbase' ? 'Wheelbase' : 'RentUFS');
    let highest = null, lowest = null;
    for (const v of withValue) {
      const val = Number(v.vehicleValue);
      if (!highest || val > Number(highest.vehicleValue)) highest = v;
      if (!lowest || val < Number(lowest.vehicleValue)) lowest = v;
    }
    const BANDS = [
      { label: 'Under $10,000', min: 0, max: 10000 },
      { label: '$10,000 – $15,000', min: 10000, max: 15000 },
      { label: '$15,000 – $20,000', min: 15000, max: 20000 },
      { label: '$20,000+', min: 20000, max: Infinity }
    ];
    const bands = BANDS.map((b) => {
      const inBand = withValue.filter((v) => {
        const val = Number(v.vehicleValue);
        return val >= b.min && val < b.max;
      });
      const bandTotal = inBand.reduce((a, v) => a + Number(v.vehicleValue), 0);
      const maxCarValue = inBand.reduce((mx, v) => Math.max(mx, Number(v.vehicleValue)), 0);
      const maxExposure = maxCarValue ? Math.max(0, maxCarValue - FLEET_HOST_DEDUCTIBLE) : 0;
      const cars = [...inBand]
        .sort((a, c) => Number(c.vehicleValue) - Number(a.vehicleValue))
        .map((v) => ({ label: carLabel(v), value: Number(v.vehicleValue), odometer: (v.odometer != null ? Number(v.odometer) : null), host: hostName(v), provider: providerOf(v) }));
      return { label: b.label, count: inBand.length, totalValue: bandTotal, maxExposure, cars };
    });
    const missingCars = vehicles
      .filter((v) => !(Number(v.vehicleValue) > 0))
      .map((v) => ({ label: carLabel(v), host: hostName(v), provider: providerOf(v) }));
    res.json({
      count,
      totalVehicles: vehicles.length,
      missingValueCount: vehicles.length - count,
      totalValue,
      avg,
      median,
      deductible: FLEET_HOST_DEDUCTIBLE,
      highest: highest ? { value: Number(highest.vehicleValue), label: carLabel(highest) } : null,
      lowest: lowest ? { value: Number(lowest.vehicleValue), label: carLabel(lowest) } : null,
      bands,
      missingCars
    });
  } catch (err) {
    console.error('❌ fleet-value error:', err.message);
    res.status(500).json({ message: 'Failed to load fleet value', error: err.message });
  }
});

// Full vehicle schedule for insurance submissions (OWNER-ONLY, READ-ONLY).
// Returns every vehicle with the identifying + valuation fields an underwriter
// asks for (VIN, plate, location, mileage, value, platform). It ONLY reads
// Vehicle records — it never touches bookings, payments, coverage, or tolls.
router.get('/fleet-vin-report', adminAuth, async (req, res) => {
  if (!isSuperAdmin(req.user)) return res.status(403).json({ message: 'Owner access required.' });
  try {
    const vehicles = await Vehicle.find({}, 'make model year vin licensePlate odometer vehicleValue location')
      .sort({ 'location.state': 1, make: 1, model: 1 })
      .lean();
    const rows = vehicles.map((v) => ({
      year: v.year || '',
      make: v.make || '',
      model: v.model || '',
      vin: v.vin || '',
      plate: v.licensePlate || '',
      city: (v.location && v.location.city) || '',
      state: (v.location && v.location.state) || '',
      odometer: (v.odometer != null ? Number(v.odometer) : null),
      value: (Number(v.vehicleValue) > 0 ? Number(v.vehicleValue) : null)
    }));
    res.json({ count: rows.length, vehicles: rows });
  } catch (err) {
    console.error('❌ fleet-vin-report error:', err.message);
    res.status(500).json({ message: 'Failed to build vehicle schedule', error: err.message });
  }
});

// ============================================================================
// Account & Retention — admin-reviewed account deletion (archive model)
// ----------------------------------------------------------------------------
// Owner-only. These endpoints let an admin review users who have REQUESTED
// account deletion and either Approve (archive the record — kept, read-only,
// greyed out, NEVER erased) or Cancel (reactivate the account). They only act
// on users who have already requested deletion, so until the user-facing
// request flow is enabled there is simply nothing in the list. Nothing here
// touches bookings, payments, insurance, tolls or any external API.
// ============================================================================

// GET /api/admin/pending-deletions — list users awaiting deletion review.
router.get('/pending-deletions', adminAuth, async (req, res) => {
  if (!isSuperAdmin(req.user)) return res.status(403).json({ message: 'Owner access required.' });
  try {
    const users = await User.find({
      'pendingDeletion.requested': true,
      accountStatus: { $ne: 'archived' }
    })
      .select('firstName lastName email phone userType accountStatus createdAt pendingDeletion')
      .sort({ 'pendingDeletion.requestedAt': 1 })
      .lean();

    const pending = users.map((u) => ({
      _id: u._id,
      firstName: u.firstName || '',
      lastName: u.lastName || '',
      email: u.email || '',
      phone: u.phone || '',
      userType: u.userType || '',
      accountStatus: u.accountStatus || 'active',
      createdAt: u.createdAt,
      requestedAt: u.pendingDeletion && u.pendingDeletion.requestedAt,
      reason: (u.pendingDeletion && u.pendingDeletion.reason) || ''
    }));

    res.json({ count: pending.length, pending });
  } catch (err) {
    console.error('❌ pending-deletions list error:', err.message);
    res.status(500).json({ message: 'Failed to load pending deletions', error: err.message });
  }
});

// POST /api/admin/pending-deletions/:id/approve — archive the account.
// Archive = keep the record (read-only, greyed out) so past bookings, rental
// agreements and license snapshots remain available. The record is NEVER
// erased. (Goodbye email is wired in a later step.)
router.post('/pending-deletions/:id/approve', adminAuth, async (req, res) => {
  if (!isSuperAdmin(req.user)) return res.status(403).json({ message: 'Owner access required.' });
  try {
    const user = await User.findById(req.params.id);
    if (!user) return res.status(404).json({ message: 'User not found.' });
    if (!user.pendingDeletion || !user.pendingDeletion.requested) {
      return res.status(400).json({ message: 'This user has not requested deletion.' });
    }

    user.accountStatus = 'archived';
    user.archivedAt = new Date();
    user.archivedBy = req.user._id;
    user.pendingDeletion.requested = false; // request has been processed
    await user.save();

    console.log(`🗄️ Account archived by admin: ${user.email} (${user._id})`);
    res.json({ message: 'Account archived.', _id: user._id, accountStatus: user.accountStatus });
  } catch (err) {
    console.error('❌ pending-deletion approve error:', err.message);
    res.status(500).json({ message: 'Failed to archive account', error: err.message });
  }
});

// POST /api/admin/pending-deletions/:id/cancel — reactivate the account,
// clearing the deletion request (user changed their mind, or admin declines).
router.post('/pending-deletions/:id/cancel', adminAuth, async (req, res) => {
  if (!isSuperAdmin(req.user)) return res.status(403).json({ message: 'Owner access required.' });
  try {
    const user = await User.findById(req.params.id);
    if (!user) return res.status(404).json({ message: 'User not found.' });
    if (!user.pendingDeletion || !user.pendingDeletion.requested) {
      return res.status(400).json({ message: 'This user has no pending deletion request.' });
    }

    user.accountStatus = 'active';
    user.deactivatedAt = undefined;
    user.pendingDeletion.requested = false;
    await user.save();

    console.log(`↩️ Deletion request cancelled by admin, account reactivated: ${user.email} (${user._id})`);
    res.json({ message: 'Deletion request cancelled. Account reactivated.', _id: user._id, accountStatus: user.accountStatus });
  } catch (err) {
    console.error('❌ pending-deletion cancel error:', err.message);
    res.status(500).json({ message: 'Failed to cancel deletion request', error: err.message });
  }
});

module.exports = router;
