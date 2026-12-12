import React, { useEffect } from 'react';
import { useSearchParams, useNavigate } from 'react-router-dom';
import axios from 'axios';
import API_URL from '../config/api';

// Dedicated Alex Profits influencer landing page (public).
//
// Standalone page — it captures the campaign ref (defaults to 'alexprofits'),
// counts the click once per browser exactly like the signup page does, then the
// CTA sends the visitor to the host signup form with the ref attached. It is
// fully self-contained and touches NOTHING in bookings, insurance, payments,
// tolls, or the existing signup flow.
const GREEN = '#00FF66';

const AlexLanding = () => {
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();

  // Record the campaign click/ref the same way Register.js / CampaignRedirect.js do.
  useEffect(() => {
    try {
      const raw = searchParams.get('ref') || 'alexprofits';
      const clean = raw.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 60) || 'alexprofits';
      localStorage.setItem('rentufs_campaign_ref', clean);
      // Count the click once per browser per campaign (refreshes don't inflate it).
      const clickFlag = `rentufs_campaign_clicked_${clean}`;
      if (!localStorage.getItem(clickFlag)) {
        localStorage.setItem(clickFlag, '1');
        axios.post(`${API_URL}/api/track/campaign-click`, { ref: clean }).catch(() => {});
      }
    } catch (e) { /* storage blocked — non-critical */ }
  }, [searchParams]);

  const goSignup = () => navigate('/register?type=host&ref=alexprofits');

  const s = {
    page: { minHeight: '100vh', background: '#0a0a0a', color: '#fff', fontFamily: '-apple-system,BlinkMacSystemFont,"Segoe UI",Arial,sans-serif', display: 'flex', flexDirection: 'column' },
    hdr: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '16px 20px', background: '#000', borderBottom: '1px solid #1c1f1d', flexShrink: 0 },
    logo: { height: 30, width: 'auto', display: 'block' },
    login: { border: `1.5px solid ${GREEN}`, color: GREEN, borderRadius: 8, padding: '7px 16px', fontSize: 13, fontWeight: 700, background: 'transparent', cursor: 'pointer' },
    wrap: { flex: 1, display: 'flex', flexDirection: 'column', justifyContent: 'center', width: '100%', maxWidth: 460, margin: '0 auto', padding: '28px 24px', textAlign: 'center', boxSizing: 'border-box' },
    feat: { display: 'inline-flex', alignItems: 'center', gap: 8, background: 'rgba(0,255,102,.14)', color: GREEN, fontWeight: 800, fontSize: 13, padding: '9px 18px', borderRadius: 24, border: '1px solid rgba(0,255,102,.4)', boxShadow: '0 0 22px rgba(0,255,102,.25)', marginBottom: 22 },
    photo: { width: 120, height: 120, borderRadius: '50%', margin: '0 auto 14px', border: `3px solid ${GREEN}`, background: '#111', display: 'flex', alignItems: 'center', justifyContent: 'center', color: GREEN, fontSize: 12, fontWeight: 700, textAlign: 'center', boxShadow: '0 0 30px rgba(0,255,102,.45)' },
    name: { color: GREEN, fontWeight: 800, fontSize: 17, marginBottom: 6 },
    quote: { color: '#c9ced6', fontSize: 14, fontStyle: 'italic', lineHeight: 1.5, maxWidth: 330, margin: '0 auto 26px' },
    h1: { fontSize: 33, lineHeight: 1.1, fontWeight: 900, margin: '0 0 14px' },
    sub: { color: '#c9ced6', fontSize: 15, lineHeight: 1.55, margin: '0 auto 24px', maxWidth: 360 },
    ul: { listStyle: 'none', textAlign: 'left', maxWidth: 330, margin: '0 auto 26px', padding: 0 },
    li: { display: 'flex', gap: 11, alignItems: 'flex-start', color: '#e5e7eb', fontSize: 15, marginBottom: 14, lineHeight: 1.4 },
    ck: { color: GREEN, fontWeight: 900, flexShrink: 0, fontSize: 16 },
    cta: { display: 'block', width: '100%', background: GREEN, color: '#042f1f', fontWeight: 900, fontSize: 17, padding: 17, borderRadius: 12, border: 'none', boxShadow: '0 0 34px rgba(0,255,102,.45)', marginBottom: 10, cursor: 'pointer' },
    micro: { color: '#8b9289', fontSize: 12.5 },
  };

  return (
    <div style={s.page}>
      <div style={s.hdr}>
        <img src="/rentufs-logo-white.svg" alt="RentUFS" style={s.logo} />
        <button style={s.login} onClick={() => navigate('/login')}>Log in</button>
      </div>
      <div style={s.wrap}>
        <div style={s.feat}>🚗 Featured by Alex Profits 🚗</div>

        <div style={s.photo}>[ Alex's photo ]</div>
        <div style={s.name}>Alex Profits</div>
        <div style={s.quote}>"Got a car sitting around? List it on RentUFS and turn it into income — 100% commission-free."</div>

        <h1 style={s.h1}>Turn Your Car Into Income — <span style={{ color: GREEN }}>100% Commission-Free</span></h1>
        <p style={s.sub}>List your car and earn on your schedule. <b style={{ color: '#fff' }}>Never a percentage</b> — just a flat low booking fee.</p>

        <ul style={s.ul}>
          <li style={s.li}><span style={s.ck}>✓</span><span><b style={{ color: '#fff' }}>100% commission-free</b> — we never take a percentage</span></li>
          <li style={s.li}><span style={s.ck}>✓</span><span><b style={{ color: '#fff' }}>Insurance included</b> on every trip</span></li>
          <li style={s.li}><span style={s.ck}>✓</span><span><b style={{ color: '#fff' }}>List your car</b> in minutes</span></li>
        </ul>

        <button style={s.cta} onClick={goSignup}>List Your Car Free &rarr;</button>
        <div style={s.micro}>Takes 2 minutes · free to list</div>
      </div>
    </div>
  );
};

export default AlexLanding;
