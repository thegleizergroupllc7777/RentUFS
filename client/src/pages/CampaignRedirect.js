import React, { useEffect } from 'react';
import { useSearchParams } from 'react-router-dom';
import axios from 'axios';
import API_URL from '../config/api';

// Public campaign tracking-redirect page.
//
// A marketing email (or any campaign link) points here with ?ref=<campaign>.
// This page records the campaign ref exactly the way the signup page already
// does — it remembers the ref in the browser so a later signup is attributed to
// the campaign, and it counts the click once per browser — then forwards the
// visitor on to the Host Guide. It is a standalone page: it reads ?ref and
// redirects, and touches nothing in bookings, insurance, payments, or tolls.
//
// The destination is a FIXED URL (not read from the query string) so this can
// never be used as an open redirect.
const HOST_GUIDE_URL = 'https://rentufs.com/host-guide';

const CampaignRedirect = () => {
  const [searchParams] = useSearchParams();

  useEffect(() => {
    try {
      const raw = searchParams.get('ref');
      if (raw) {
        const clean = raw.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 60);
        if (clean) {
          localStorage.setItem('rentufs_campaign_ref', clean);
          // Count the click once per browser per campaign (refreshes don't inflate it).
          const clickFlag = `rentufs_campaign_clicked_${clean}`;
          if (!localStorage.getItem(clickFlag)) {
            localStorage.setItem(clickFlag, '1');
            axios.post(`${API_URL}/api/track/campaign-click`, { ref: clean }).catch(() => {});
          }
        }
      }
    } catch (e) { /* storage blocked — non-critical */ }
    // Forward to the Host Guide (fixed destination; never from user input).
    window.location.replace(HOST_GUIDE_URL);
  }, [searchParams]);

  return (
    <div style={{ minHeight: '60vh', display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#6b7280', fontFamily: 'Arial, Helvetica, sans-serif', fontSize: '0.95rem' }}>
      Taking you to the Host Guide…
    </div>
  );
};

export default CampaignRedirect;
