/**
 * One-time backfill: freeze a renter-identity snapshot onto existing bookings.
 *
 * For every booking that does not yet have a renterSnapshot and whose driver still
 * exists, this captures the driver's current identity (name, contact, license #,
 * state, expiration, license photo, verification selfie, DOB, address) onto the
 * booking — so completed/cancelled reservations keep a permanent, delete-proof
 * record even if the driver later deletes their account.
 *
 * SAFE:
 *  - Only fills bookings that have NO snapshot yet (never overwrites one).
 *  - Skips bookings whose driver is already gone (nothing to capture).
 *  - Writes nothing in --dry-run mode.
 *
 * Usage:
 *   node server/scripts/backfillRenterSnapshots.js --dry-run   # count only, no writes
 *   node server/scripts/backfillRenterSnapshots.js             # perform the backfill
 */
const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../../.env') });
const mongoose = require('mongoose');
const Booking = require('../models/Booking');
const { captureRenterSnapshot } = require('../utils/renterSnapshot');

const DRY_RUN = process.argv.includes('--dry-run');

async function run() {
  if (!process.env.MONGODB_URI) {
    console.error('❌ MONGODB_URI not set. Check your .env.');
    process.exit(1);
  }
  await mongoose.connect(process.env.MONGODB_URI);
  console.log(`✅ Connected. Mode: ${DRY_RUN ? 'DRY RUN (no writes)' : 'LIVE backfill'}`);

  // Only bookings that have a driver and no snapshot yet.
  const filter = {
    driver: { $ne: null },
    $or: [
      { renterSnapshot: { $exists: false } },
      { 'renterSnapshot.capturedAt': { $exists: false } }
    ]
  };

  const total = await Booking.countDocuments(filter);
  console.log(`📋 Bookings needing a snapshot: ${total}`);

  let captured = 0;
  let skippedNoDriver = 0;
  let processed = 0;

  const cursor = Booking.find(filter).cursor();
  for (let booking = await cursor.next(); booking != null; booking = await cursor.next()) {
    processed++;
    const ok = await captureRenterSnapshot(booking, 'backfill');
    if (!ok) {
      skippedNoDriver++;
      continue;
    }
    if (!DRY_RUN) {
      await booking.save();
    }
    captured++;
    if (processed % 50 === 0) {
      console.log(`  …processed ${processed}/${total} (captured ${captured}, skipped ${skippedNoDriver})`);
    }
  }

  console.log('──────────────────────────────────────────');
  console.log(`Processed:            ${processed}`);
  console.log(`Snapshots captured:   ${captured}${DRY_RUN ? ' (would capture — dry run)' : ''}`);
  console.log(`Skipped (driver gone):${skippedNoDriver}`);
  console.log('✅ Done.');

  await mongoose.disconnect();
  process.exit(0);
}

run().catch(async (err) => {
  console.error('❌ Backfill failed:', err);
  try { await mongoose.disconnect(); } catch (_) {}
  process.exit(1);
});
