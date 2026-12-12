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
    nav: { display: 'flex', alignItems: 'center', gap: 16 },
    browse: { color: '#c9ced6', fontSize: 13, background: 'none', border: 'none', cursor: 'pointer' },
    login: { border: `1.5px solid ${GREEN}`, color: GREEN, borderRadius: 8, padding: '7px 16px', fontSize: 13, fontWeight: 700, background: 'transparent', cursor: 'pointer' },
    wrap: { flex: 1, display: 'flex', flexDirection: 'column', width: '100%', maxWidth: 460, margin: '0 auto', padding: '28px 24px', boxSizing: 'border-box' },
    spTop: { flex: 1 },
    spMid: { flex: 1 },
    spBot: { flex: 1 },
    featRow: { display: 'flex', justifyContent: 'center', marginBottom: 0 },
    feat: { display: 'inline-flex', alignItems: 'center', gap: 8, background: 'rgba(0,255,102,.14)', color: GREEN, fontWeight: 800, fontSize: 13, padding: '9px 18px', borderRadius: 24, border: '1px solid rgba(0,255,102,.4)', boxShadow: '0 0 22px rgba(0,255,102,.25)' },
    card: { display: 'flex', gap: 14, alignItems: 'center', background: '#121512', border: '1px solid rgba(0,255,102,.35)', borderRadius: 16, padding: 16, marginBottom: 26, boxShadow: '0 0 30px rgba(0,255,102,.08)' },
    photo: { width: 62, height: 62, borderRadius: '50%', flexShrink: 0, border: `2px solid ${GREEN}`, background: '#0a0a0a', display: 'flex', alignItems: 'center', justifyContent: 'center', color: GREEN, fontSize: 10, fontWeight: 700, textAlign: 'center', boxShadow: '0 0 16px rgba(0,255,102,.4)' },
    cardNm: { color: GREEN, fontWeight: 800, fontSize: 14, marginBottom: 3 },
    cardTl: { color: '#d1d5db', fontSize: 13.5, fontStyle: 'italic', lineHeight: 1.45 },
    h1: { fontSize: 33, lineHeight: 1.1, fontWeight: 900, margin: '0 0 14px' },
    sub: { color: '#c9ced6', fontSize: 15, lineHeight: 1.55, margin: '0 0 24px' },
    ul: { listStyle: 'none', margin: '0 0 26px', padding: 0 },
    li: { display: 'flex', gap: 11, alignItems: 'flex-start', color: '#e5e7eb', fontSize: 15, marginBottom: 14, lineHeight: 1.4 },
    ck: { color: GREEN, fontWeight: 900, flexShrink: 0, fontSize: 16 },
    cta: { display: 'block', width: '100%', background: GREEN, color: '#042f1f', fontWeight: 900, fontSize: 17, padding: 17, borderRadius: 12, border: 'none', boxShadow: '0 0 34px rgba(0,255,102,.45)', marginBottom: 10, cursor: 'pointer', textAlign: 'center' },
    micro: { color: '#8b9289', fontSize: 12.5, textAlign: 'center' },
  };

  return (
    <div style={s.page}>
      <div style={s.hdr}>
        <img src="/rentufs-logo-white.svg" alt="RentUFS" style={s.logo} />
        <div style={s.nav}>
          <button style={s.browse} onClick={() => navigate('/marketplace')}>Browse Cars</button>
          <button style={s.login} onClick={() => navigate('/login')}>Log in</button>
        </div>
      </div>
      <div style={s.wrap}>
        <div style={s.spTop} />
        <div style={s.featRow}><span style={s.feat}>🚗 Featured by Alex Profits 🚗</span></div>
        <div style={s.spMid} />

        <div style={s.card}>
          <div style={s.photo}>[ Alex's photo ]</div>
          <div>
            <div style={s.cardNm}>Featured by Alex Profits</div>
            <div style={s.cardTl}>"Got a car sitting around? List it on RentUFS — 100% commission-free."</div>
          </div>
        </div>

        <h1 style={s.h1}>Turn Your Car Into Income — <span style={{ color: GREEN }}>100% Commission-Free</span></h1>
        <p style={s.sub}>List your car and earn on your schedule. <b style={{ color: '#fff' }}>Never a percentage</b> — just a flat low booking fee.</p>

        <ul style={s.ul}>
          <li style={s.li}><span style={s.ck}>✓</span><span><b style={{ color: '#fff' }}>100% commission-free</b> — we never take a percentage</span></li>
          <li style={s.li}><span style={s.ck}>✓</span><span><b style={{ color: '#fff' }}>Insurance included</b> on every trip</span></li>
          <li style={s.li}><span style={s.ck}>✓</span><span><b style={{ color: '#fff' }}>List your car</b> in minutes</span></li>
        </ul>

        <button style={s.cta} onClick={goSignup}>List Your Car Free &rarr;</button>
        <div style={s.micro}>Takes 2 minutes · free to list</div>
        <div style={s.spBot} />
      </div>
    </div>
  );
};

export default AlexLanding;
