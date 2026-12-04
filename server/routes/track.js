const express = require('express');
const router = express.Router();
const CampaignClick = require('../models/CampaignClick');

// Public, no-auth: records an anonymous click on a campaign/influencer link
// (e.g. ?ref=alexprofits). Purely a marketing reach counter — stores NO personal
// data and touches nothing in bookings, insurance, tolls, Stripe, or payouts.
// The frontend dedupes per browser so refreshes don't inflate the count. This
// endpoint never blocks or errors the page: bad input or a DB hiccup just
// returns ok:false and the visitor's experience is unaffected.
router.post('/campaign-click', async (req, res) => {
  try {
    const raw = req.body?.ref;
    const ref = typeof raw === 'string'
      ? raw.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 60)
      : '';
    if (!ref) return res.status(200).json({ ok: false });

    const now = new Date();
    await CampaignClick.updateOne(
      { ref },
      {
        $inc: { clicks: 1 },
        $set: { lastClickAt: now },
        $setOnInsert: { firstClickAt: now }
      },
      { upsert: true }
    );
    res.json({ ok: true });
  } catch (error) {
    // Never let a metric break the page.
    res.status(200).json({ ok: false });
  }
});

module.exports = router;
