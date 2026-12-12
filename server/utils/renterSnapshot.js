const User = require('../models/User');

// ─────────────────────────────────────────────────────────────────────────────
// Renter identity snapshot (record-keeping)
//
// Freezes a copy of the renter's identity onto the booking so a completed /
// cancelled reservation keeps a permanent, delete-proof record — even if the
// driver later deletes their account or removes their ID from their profile.
//
// SAFETY: this is strictly best-effort. It NEVER throws. A snapshot failure must
// never block signing, completion, cancellation, or any booking flow. If the
// driver is already gone or anything goes wrong, it simply logs and returns false
// and leaves any existing snapshot untouched.
// ─────────────────────────────────────────────────────────────────────────────

// Capture the driver's current identity onto booking.renterSnapshot (in memory).
// The caller is responsible for persisting the booking (booking.save()).
//
// opts.onlyIfAbsent (default-safe at close paths): when true, we NEVER overwrite a
// snapshot that already exists. This enforces "lock-once" — the identity captured
// at signing (what the renter actually presented to take the car) can never be
// replaced later with blank/altered profile data. It closes the bypass where a
// renter removes their license mid-trip hoping the close step overwrites the
// frozen copy.
async function captureRenterSnapshot(booking, trigger, opts) {
  try {
    if (!booking || !booking.driver) return false;
    if (opts && opts.onlyIfAbsent && booking.renterSnapshot && booking.renterSnapshot.capturedAt) {
      return false; // already locked — do not overwrite
    }
    const driverId = booking.driver._id || booking.driver;
    const u = await User.findById(driverId).select(
      'firstName lastName email phone dateOfBirth address driverLicense'
    );
    if (!u) return false; // driver already deleted — nothing left to capture

    const dl = u.driverLicense || {};
    const addr = u.address || {};

    booking.renterSnapshot = {
      capturedAt: new Date(),
      trigger: trigger || 'unknown',
      firstName: u.firstName,
      lastName: u.lastName,
      email: u.email,
      phone: u.phone,
      dateOfBirth: u.dateOfBirth,
      address: {
        street: addr.street,
        apt: addr.apt,
        city: addr.city,
        state: addr.state,
        zipCode: addr.zipCode
      },
      driverLicense: {
        licenseNumber: dl.licenseNumber,
        state: dl.state,
        expirationDate: dl.expirationDate,
        licenseImage: dl.licenseImage,
        verificationSelfie: dl.verificationSelfie,
        verified: dl.verified
      }
    };
    return true;
  } catch (e) {
    console.error('⚠️ captureRenterSnapshot failed (non-blocking):', e.message);
    return false;
  }
}

// Shape a stored snapshot to look exactly like a populated `driver` object, so the
// existing rental-agreement UI renders it with zero frontend changes.
function snapshotToDriverShape(snap, fallbackId) {
  if (!snap) return null;
  return {
    _id: fallbackId || null,
    firstName: snap.firstName,
    lastName: snap.lastName,
    email: snap.email,
    phone: snap.phone,
    dateOfBirth: snap.dateOfBirth,
    address: snap.address,
    driverLicense: snap.driverLicense
  };
}

module.exports = { captureRenterSnapshot, snapshotToDriverShape };
