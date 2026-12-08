const mongoose = require('mongoose');

// Owner's running tally of TeqMobility weekly bills, grouped by month. Each entry
// is one weekly bill the owner chose to log from the Insurance reconciliation, so
// the month-to-date totals and overstay losses are remembered permanently and
// visible on any device. Purely an owner record-keeping ledger — it stores only
// the day counts and the driver names already shown on the bill, and it touches
// NOTHING in bookings, insurance carriers, Stripe, tolls, or payouts.
const shortfallSchema = new mongoose.Schema({
  driver: { type: String, trim: true, maxlength: 120 },
  days: { type: Number, default: 0 },
  // 'extra' = on the bill but not matched in your tab (overstay / name mismatch);
  // 'matched' = a matched trip where your record came up short.
  kind: { type: String, enum: ['matched', 'extra'], default: 'extra' }
}, { _id: false });

const insuranceBillTallySchema = new mongoose.Schema({
  month: { type: String, required: true, index: true },   // e.g. "2026-12"
  label: { type: String, trim: true, maxlength: 80, default: '' }, // e.g. "Nov 30 – Dec 6"
  teqDays: { type: Number, default: 0 },                  // total billed days on this bill
  yourDays: { type: Number, default: 0 },                 // your coverage days at time logged
  net: { type: Number, default: 0 },                      // yourDays - teqDays
  shortfalls: { type: [shortfallSchema], default: [] },
  addedBy: { type: String, default: '' }
}, { timestamps: true });

module.exports = mongoose.model('InsuranceBillTally', insuranceBillTallySchema);
