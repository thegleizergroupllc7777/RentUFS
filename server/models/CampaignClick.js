const mongoose = require('mongoose');

// Anonymous click counter for campaign / influencer links (e.g. ?ref=alexprofits
// from an influencer video). One document per campaign tag, holding a running
// click total and first/last click timestamps. Purely a marketing reach metric —
// it stores NO personal data and touches nothing in bookings, insurance, tolls,
// Stripe, or payouts. The frontend dedupes per browser so refreshes don't inflate
// the count, which makes this roughly "unique people reached" per campaign.
const campaignClickSchema = new mongoose.Schema({
  ref: { type: String, required: true, unique: true, trim: true, maxlength: 60 },
  clicks: { type: Number, default: 0 },
  firstClickAt: { type: Date, default: null },
  lastClickAt: { type: Date, default: null }
}, { timestamps: true });

module.exports = mongoose.model('CampaignClick', campaignClickSchema);
