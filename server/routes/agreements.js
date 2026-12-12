const express = require('express');
const Booking = require('../models/Booking');
const User = require('../models/User');
const auth = require('../middleware/auth');
const { captureRenterSnapshot, snapshotToDriverShape } = require('../utils/renterSnapshot');

const router = express.Router();

// ─────────────────────────────────────────────────────────────────────────────
// ONE-TIME maintenance: freeze renter-identity snapshots onto EXISTING bookings
// that don't have one yet (admin-only). This is a throwaway tool — it is removed
// once the one-time backfill has been run.
//
// SAFE: only fills bookings that have NO snapshot yet (never overwrites), skips
// bookings whose driver is already gone, and never deletes anything. Pass
// { dryRun: true } to get a count with zero writes.
// ─────────────────────────────────────────────────────────────────────────────
router.post('/backfill-snapshots', auth, async (req, res) => {
  try {
    if (!req.user || req.user.role !== 'admin') {
      return res.status(403).json({ message: 'Admin only.' });
    }
    const dryRun = !!(req.body && req.body.dryRun);
    const filter = {
      driver: { $ne: null },
      $or: [
        { renterSnapshot: { $exists: false } },
        { 'renterSnapshot.capturedAt': { $exists: false } }
      ]
    };
    const toFreeze = await Booking.countDocuments(filter);
    if (dryRun) {
      return res.json({ dryRun: true, toFreeze, message: `This will freeze ${toFreeze} existing reservation(s).` });
    }
    let captured = 0, skipped = 0, processed = 0;
    const cursor = Booking.find(filter).cursor();
    for (let b = await cursor.next(); b != null; b = await cursor.next()) {
      processed++;
      const ok = await captureRenterSnapshot(b, 'backfill');
      if (!ok) { skipped++; continue; }
      await b.save();
      captured++;
    }
    console.log(`🧊 Snapshot backfill: froze ${captured}, skipped ${skipped} of ${processed}`);
    res.json({
      dryRun: false, processed, captured, skipped,
      message: `Froze ${captured} reservation(s).${skipped ? ` ${skipped} skipped (driver already deleted).` : ''}`
    });
  } catch (error) {
    console.error('❌ Snapshot backfill failed:', error);
    res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// Get agreement data for a booking
router.get('/:bookingId', auth, async (req, res) => {
  try {
    const booking = await Booking.findById(req.params.bookingId)
      .populate('vehicle')
      .populate('driver', 'firstName lastName email phone dateOfBirth address driverLicense')
      .populate('host', 'firstName lastName email phone hostInfo.accountType hostInfo.businessName hostInfo.dba hostInfo.displayPreference hostAgreement.signature hostAgreement.signedAt');

    if (!booking) {
      return res.status(404).json({ message: 'Booking not found' });
    }

    // Only driver or host can view agreement — plus platform admins (read-only),
    // so the admin booking page can pull up the full living contract. This does
    // not affect signing, which remains locked to the renter below.
    // Null-safe: if the driver later deleted their account, booking.driver is null —
    // the frozen snapshot below is exactly what keeps this record viewable.
    const userId = req.user._id.toString();
    const isAdmin = req.user.role === 'admin';
    const driverIdStr = booking.driver && booking.driver._id ? booking.driver._id.toString() : null;
    const hostIdStr = booking.host && booking.host._id ? booking.host._id.toString() : null;
    if (!isAdmin && driverIdStr !== userId && hostIdStr !== userId) {
      return res.status(403).json({ message: 'Unauthorized' });
    }

    // Record-keeping: once the renter's identity has been frozen (captured at
    // signing), serve the FROZEN snapshot instead of the live profile — so the
    // identity on the agreement never changes mid-trip and is delete-proof. Trip
    // details (extensions, inspections, dates, tolls, status) stay live because
    // only the `driver` object is swapped; the rest of the booking is untouched.
    const snap = booking.renterSnapshot;
    if (snap && snap.capturedAt) {
      const payload = booking.toObject();
      payload.driver = snapshotToDriverShape(snap, booking.driver && booking.driver._id);
      payload.renterSnapshotFrozen = true;
      return res.json(payload);
    }

    res.json(booking);
  } catch (error) {
    console.error('❌ Error fetching agreement:', error);
    res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// Sign the rental agreement
router.post('/:bookingId/sign', auth, async (req, res) => {
  try {
    const { signature, signatureImage } = req.body;

    if (!signature || !signature.trim()) {
      return res.status(400).json({ message: 'Full legal name is required' });
    }

    if (!signatureImage) {
      return res.status(400).json({ message: 'Drawn signature is required' });
    }

    const booking = await Booking.findById(req.params.bookingId)
      .populate('vehicle')
      .populate('driver', 'firstName lastName email phone')
      .populate('host', 'firstName lastName email phone hostInfo.accountType hostInfo.businessName hostInfo.dba hostInfo.displayPreference');

    if (!booking) {
      return res.status(404).json({ message: 'Booking not found' });
    }

    // Only the driver can sign
    if (booking.driver._id.toString() !== req.user._id.toString()) {
      return res.status(403).json({ message: 'Only the renter can sign the agreement' });
    }

    // Don't allow re-signing
    if (booking.agreement && booking.agreement.signed) {
      return res.status(400).json({ message: 'Agreement has already been signed' });
    }

    // Update agreement on booking
    booking.agreement = {
      signed: true,
      signedAt: new Date(),
      driverSignature: signature.trim(),
      signatureImage: signatureImage,
      amendments: []
    };

    // Record-keeping: freeze a baseline copy of the renter's identity at signing.
    // Best-effort — never blocks signing (see utils/renterSnapshot.js).
    await captureRenterSnapshot(booking, 'signing');

    await booking.save();

    console.log('✅ Rental agreement signed for booking:', booking.reservationId);

    res.json({
      message: 'Agreement signed successfully',
      agreement: booking.agreement
    });
  } catch (error) {
    console.error('❌ Error signing agreement:', error);
    res.status(500).json({ message: 'Server error', error: error.message });
  }
});

module.exports = router;
