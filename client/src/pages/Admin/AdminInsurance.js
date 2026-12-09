import React, { useCallback, useEffect, useRef, useState } from 'react';
import axios from '../../config/axios';
import AdminLayout from './AdminLayout';
import CarrierRoutingPanel from './CarrierRoutingPanel';
import { useAuth } from '../../context/AuthContext';

// ── TeqMobility bill reconciliation (100% client-side) ──────────────────────
// Everything below runs in the browser only. It READS the TeqMobility invoice
// CSV the owner uploads and COMPARES its day counts against the coverage days
// already on this page. It never uploads the file anywhere, never writes to the
// server, and never touches a booking, payment, coverage, or toll. Worst case:
// it shows a wrong number on screen. It cannot move money or change any data.

// Normalize a name/vehicle for matching: lowercase, collapse whitespace, trim.
const norm = (s) => String(s == null ? '' : s).toLowerCase().replace(/\s+/g, ' ').trim();

// Minimal RFC-4180-ish CSV parser: handles quoted fields, escaped quotes ("")
// and commas/newlines inside quotes. Returns an array of string arrays.
const parseCsv = (text) => {
  const rows = [];
  let row = [], field = '', inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else { inQuotes = false; }
      } else { field += c; }
    } else if (c === '"') { inQuotes = true; }
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\r') { /* skip */ }
    else if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else { field += c; }
  }
  if (field.length > 0 || row.length > 0) { row.push(field); rows.push(row); }
  return rows;
};

// Turn the TeqMobility CSV text into a reconciliation against `pageRows` (your
// coverage rows) and your `yourTotal` days. Pure function — no side effects.
const reconcileTeq = (text, pageRows, yourTotal) => {
  const grid = parseCsv(text).filter((r) => r.some((c) => String(c).trim() !== ''));
  if (grid.length < 2) throw new Error('That file has no rows to read.');

  const header = grid[0].map(norm);
  const findCol = (needles) => header.findIndex((h) => needles.some((n) => h.includes(n)));
  const driverCol = findCol(['driver']);
  const daysCol = findCol(['days']);
  const vehicleCol = findCol(['vehicle']);
  const startCol = findCol(['start']); // "Start date" — used to pair up repeat trips
  if (driverCol < 0 || daysCol < 0) {
    throw new Error("Couldn't find a 'Driver' and 'Days' column in that file. Is it the TeqMobility invoice CSV?");
  }

  // Parse the date out of a "MM/DD/YYYY - 8:42 PM" cell (drops the time suffix).
  // Splits only on a space-dash-space so date strings that use internal dashes
  // (e.g. YYYY-MM-DD) survive. Returns epoch ms, or null if unparseable.
  const parseStart = (raw) => {
    const s = String(raw || '').split(/\s[-–—]\s/)[0].trim();
    const t = Date.parse(s);
    return Number.isNaN(t) ? null : t;
  };

  // Keep every TeqMobility line SEPARATE (do NOT aggregate). A driver who rented
  // the same car twice keeps one line per trip, and each line is consumed at most
  // once during matching — so two trips on the same car no longer collide into a
  // single inflated total.
  const teqLines = [];
  let teqTotal = 0;
  for (let i = 1; i < grid.length; i++) {
    const cols = grid[i];
    const driver = norm(cols[driverCol]);
    if (!driver) continue;
    const days = parseInt(String(cols[daysCol] || '').replace(/[^0-9-]/g, ''), 10) || 0;
    const veh = vehicleCol >= 0 ? norm(cols[vehicleCol]) : '';
    const start = startCol >= 0 ? parseStart(cols[startCol]) : null;
    teqTotal += days;
    teqLines.push({ driver, veh, days, start, used: false });
  }

  // Match each of your rows to ONE unused TeqMobility line. Prefer the same
  // driver + vehicle; among those, the line whose start date is closest to your
  // trip's start (so two trips on the same car pair up correctly). Falls back to
  // same-driver-any-vehicle, then leaves the row unmatched ("missing").
  const pickLine = (dn, vn, startMs) => {
    const pool = (matchVeh) => teqLines
      .map((l, idx) => ({ l, idx }))
      .filter(({ l }) => !l.used && l.driver === dn && (matchVeh ? l.veh === vn : true));
    let candidates = pool(true);
    if (candidates.length === 0) candidates = pool(false);
    if (candidates.length === 0) return null;
    candidates.sort((a, b) => {
      const da = (startMs != null && a.l.start != null) ? Math.abs(a.l.start - startMs) : Number.MAX_SAFE_INTEGER;
      const db = (startMs != null && b.l.start != null) ? Math.abs(b.l.start - startMs) : Number.MAX_SAFE_INTEGER;
      if (da !== db) return da - db;
      return a.idx - b.idx; // stable: earliest line first when dates are equal/absent
    });
    return candidates[0].idx;
  };

  const recon = pageRows.map((r) => {
    const dn = norm(r.driver);
    const vn = norm(r.vehicle);
    const startMs = r.startDate ? Date.parse(r.startDate) : null;
    const idx = pickLine(dn, vn, startMs);
    const yourDays = Number(r.days) || 0;
    let status, diff = null, teqDays = null;
    if (idx == null) { status = 'missing'; }
    else {
      teqLines[idx].used = true; // consume this line so no other row can reuse it
      teqDays = teqLines[idx].days;
      diff = yourDays - teqDays;
      status = diff === 0 ? 'match' : (diff > 0 ? 'ahead' : 'short');
    }
    return { ...r, yourDays, teqDays, diff, status };
  });

  // TeqMobility lines that never matched any of your rows, summed per driver.
  const extraByDriver = new Map();
  teqLines.forEach((l) => { if (!l.used) extraByDriver.set(l.driver, (extraByDriver.get(l.driver) || 0) + l.days); });
  const extra = [];
  extraByDriver.forEach((days, driver) => extra.push({ driver, days }));

  const counts = { match: 0, ahead: 0, short: 0, missing: 0 };
  recon.forEach((r) => { counts[r.status] = (counts[r.status] || 0) + 1; });

  return { recon, extra, teqTotal, yourTotal: yourTotal || 0, net: (yourTotal || 0) - teqTotal, counts };
};

// Visual style per reconciliation status.
const STATUS_STYLE = {
  match: { bg: 'rgba(16,185,129,.14)', fg: '#10b981', label: '✓ Match' },
  ahead: { bg: 'rgba(47,155,255,.14)', fg: '#3aa0ff', label: '▲ You ahead' },
  short: { bg: 'rgba(239,68,68,.16)', fg: '#f87171', label: '⚠ Short' },
  missing: { bg: 'rgba(245,158,11,.16)', fg: '#fbbf24', label: '• Not on bill' }
};

// Insurance billing only starts when the TeqMobility contract is signed —
// there is nothing to bill before coverage existed, so never offer earlier
// months. Change these two numbers if the contract effective date changes.
const INSURANCE_START_YEAR = 2026;  // contract effective year
const INSURANCE_START_MONTH = 6;    // contract effective month (6 = June)

const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'
];

// Build the list of selectable months from the contract start up to the current
// month. If the contract start is in the future, show just that start month.
const buildMonths = () => {
  const now = new Date();
  const list = [];
  let y = now.getFullYear();
  let m = now.getMonth() + 1;
  // If we're still before the contract starts, anchor on the start month itself
  // so the dropdown is never empty.
  if (y < INSURANCE_START_YEAR || (y === INSURANCE_START_YEAR && m < INSURANCE_START_MONTH)) {
    y = INSURANCE_START_YEAR;
    m = INSURANCE_START_MONTH;
  }
  while (y > INSURANCE_START_YEAR || (y === INSURANCE_START_YEAR && m >= INSURANCE_START_MONTH)) {
    list.push({
      value: `${y}-${String(m).padStart(2, '0')}`,
      label: `${MONTH_NAMES[m - 1]} ${y}`
    });
    m -= 1;
    if (m === 0) { m = 12; y -= 1; }
  }
  return list;
};

// Trip dates are stored as midnight UTC of the selected day, so format them in UTC —
// otherwise a browser east of UTC shows the previous day (matches the bookings view).
const fmtDate = (d) => (d ? new Date(d).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' }) : '—');

// Remember an uploaded TeqMobility bill per month in the browser so it survives
// navigating between admin tabs. Stored locally only (localStorage) — never sent
// anywhere, exactly like the in-memory reconciliation. Every access is wrapped so
// private mode / full storage just falls back to "not remembered".
const teqStoreKey = (m) => `rentufs.teqBill.${m}`;
const saveTeqBill = (m, name, text) => {
  try { localStorage.setItem(teqStoreKey(m), JSON.stringify({ name, text })); } catch (e) { /* ignore */ }
};
const readTeqBill = (m) => {
  try { const raw = localStorage.getItem(teqStoreKey(m)); return raw ? JSON.parse(raw) : null; } catch (e) { return null; }
};
const clearTeqBill = (m) => {
  try { localStorage.removeItem(teqStoreKey(m)); } catch (e) { /* ignore */ }
};

// Owner-only page: monthly TeqMobility insurance reconciliation. Shows total
// COVERAGE DAYS (split Basic vs Premium) plus the line-by-line list so the owner
// can match the provider's invoice. Read-only — no rates, no dollars, no edits.
const AdminInsurance = () => {
  const { user: me } = useAuth();
  const MONTHS = buildMonths();
  const [month, setMonth] = useState(MONTHS[0]?.value || '');
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  // TeqMobility bill reconciliation state (client-side only).
  const [teq, setTeq] = useState(null);          // reconciliation result, or null
  const [teqFile, setTeqFile] = useState('');    // uploaded file name, for display
  const [teqError, setTeqError] = useState('');
  const fileRef = useRef(null);
  // Running tally (permanent, owner-only) — the logged weekly bills for this month.
  const [tally, setTally] = useState(null);
  const [tallyBusy, setTallyBusy] = useState(false);

  const load = useCallback(async () => {
    if (!month) return;
    setLoading(true);
    setError('');
    try {
      const { data } = await axios.get('/api/admin/insurance-billing', { params: { month } });
      setData(data);
    } catch (err) {
      setError(err.response?.data?.message || 'Failed to load insurance billing');
    } finally {
      setLoading(false);
    }
  }, [month]);

  useEffect(() => {
    if (me?.isSuperAdmin) load();
  }, [load, me]);

  // Read + compare the TeqMobility invoice entirely in the browser. Nothing is
  // uploaded or saved; this only sets on-screen state.
  const handleTeqFile = (e) => {
    const file = e.target.files && e.target.files[0];
    if (fileRef.current) fileRef.current.value = ''; // allow re-selecting the same file
    if (!file) return;
    setTeqError('');
    const reader = new FileReader();
    reader.onload = () => {
      const text = String(reader.result || '');
      try {
        const result = reconcileTeq(text, data?.rows || [], data?.totalDays || 0);
        setTeq(result);
        setTeqFile(file.name);
        saveTeqBill(month, file.name, text); // remember it for this month
      } catch (err) {
        setTeq(null);
        setTeqFile('');
        setTeqError(err.message || 'Could not read that file.');
      }
    };
    reader.onerror = () => setTeqError('Could not read that file.');
    reader.readAsText(file);
  };

  // Re-apply a remembered bill whenever the coverage data (re)loads or the month
  // changes — this is what makes an uploaded bill survive leaving and returning to
  // the Insurance tab. Guarded on data.month === month so it never compares a bill
  // against the wrong month's rows mid-reload. Same read-only comparison as upload.
  useEffect(() => {
    if (!data || data.month !== month) return;
    const saved = readTeqBill(month);
    if (!saved || !saved.text) return;
    try {
      const result = reconcileTeq(saved.text, data.rows || [], data.totalDays || 0);
      setTeq(result);
      setTeqFile(saved.name || 'Saved bill');
      setTeqError('');
    } catch (e) {
      setTeq(null);
      setTeqFile('');
    }
  }, [data, month]);

  // Any change of month clears the on-screen reconciliation; the effect above then
  // restores that month's remembered bill (if any) once its data has loaded.
  const changeMonth = (value) => {
    setMonth(value);
    setTeq(null);
    setTeqFile('');
    setTeqError('');
  };

  // Forget the remembered bill for this month (the "Remove" control).
  const clearTeq = () => {
    clearTeqBill(month);
    setTeq(null);
    setTeqFile('');
    setTeqError('');
  };

  // ── Running tally (permanent, server-stored, owner-only) ──────────────────
  const loadTally = useCallback(async () => {
    if (!month) return;
    try {
      const { data } = await axios.get('/api/admin/insurance-tally', { params: { month } });
      setTally(data);
    } catch (e) { /* non-blocking */ }
  }, [month]);

  useEffect(() => {
    if (me?.isSuperAdmin) loadTally();
  }, [loadTally, me]);

  // Log the currently-reconciled bill into the month's running tally.
  const addToTally = async () => {
    if (!teq) return;
    const def = String(teqFile || '').replace(/\.csv$/i, '');
    const label = window.prompt('Label this bill (e.g. "Nov 30 – Dec 6"):', def);
    if (label === null) return; // cancelled
    const shortfalls = [
      ...teq.recon.filter((r) => r.status === 'short').map((r) => ({ driver: r.driver, days: Math.abs(r.diff), kind: 'matched' })),
      ...teq.extra.map((x) => ({ driver: x.driver, days: x.days, kind: 'extra' })),
    ];
    setTallyBusy(true);
    try {
      await axios.post('/api/admin/insurance-tally', {
        month, label: String(label).slice(0, 80),
        teqDays: teq.teqTotal, yourDays: teq.yourTotal, net: teq.net, shortfalls,
      });
      await loadTally();
    } catch (e) { /* non-blocking */ }
    finally { setTallyBusy(false); }
  };

  const removeTallyEntry = async (id) => {
    if (!window.confirm('Remove this bill from the running tally? This only affects the tally, nothing else.')) return;
    try {
      await axios.delete(`/api/admin/insurance-tally/${id}`);
      await loadTally();
    } catch (e) { /* non-blocking */ }
  };

  const downloadCsv = () => {
    if (!data) return;
    const headers = ['Reservation', 'Vehicle', 'Driver', 'State', 'Coverage', 'Days', 'Trip Start', 'Trip End', 'Status', 'Coverage Activated'];
    const esc = (v) => {
      const s = String(v == null ? '' : v);
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const lines = [headers.join(',')];
    (data.rows || []).forEach((r) => {
      lines.push([
        r.reservationId, r.vehicle, r.driver, r.state, r.tier, r.days,
        fmtDate(r.startDate), fmtDate(r.endDate), r.status, r.activated ? 'Yes' : 'No'
      ].map(esc).join(','));
    });
    lines.push('');
    lines.push(['', '', '', 'TOTAL DAYS', data.totalDays].map(esc).join(','));
    const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `rentufs-insurance-${month}.csv`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  // Belt-and-suspenders: the nav link and the server already gate this, but
  // guard the page too so a regular admin who guesses the URL sees nothing.
  if (!me?.isSuperAdmin) {
    return (
      <AdminLayout title="Insurance" subtitle="Owner only">
        <div className="admin-error">This page is restricted to the platform owner.</div>
      </AdminLayout>
    );
  }

  const summary = data?.summary || [];
  const rows = data?.rows || [];
  const monthLabel = MONTHS.find((x) => x.value === month)?.label || month;

  return (
    <AdminLayout title="Insurance Billing" subtitle="Monthly coverage days to reconcile with the insurance provider — owner only" onRefresh={load}>
      {error && <div className="admin-error">{error}</div>}

      <div className="admin-toolbar">
        <select value={month} onChange={(e) => changeMonth(e.target.value)}>
          {MONTHS.map((mo) => <option key={mo.value} value={mo.value}>{mo.label}</option>)}
        </select>
        <button className="admin-btn" onClick={load} disabled={loading}>{loading ? 'Loading...' : 'Refresh'}</button>
        <button className="admin-btn primary" onClick={downloadCsv} disabled={loading || rows.length === 0}>⬇ Download CSV</button>
        <input ref={fileRef} type="file" accept=".csv,text/csv" onChange={handleTeqFile} style={{ display: 'none' }} />
        <button
          className="admin-btn"
          onClick={() => fileRef.current && fileRef.current.click()}
          disabled={loading || rows.length === 0}
          title="Compare the TeqMobility invoice CSV against your coverage days — read-only"
          style={{ background: '#1f6feb', borderColor: '#1f6feb', color: '#fff' }}
        >⬆ Upload TeqMobility Bill</button>
      </div>

      {teqError && <div className="admin-error" style={{ marginBottom: '1rem' }}>{teqError}</div>}

      {/* Owner-only control: which carrier (TeqMobility / Vishal) insures by state. */}
      <CarrierRoutingPanel />

      <div style={{ background: '#1a1a1a', border: '1px solid #333', borderRadius: 8, padding: '10px 14px', margin: '0 0 1rem', fontSize: '0.85rem', color: '#bbb' }}>
        💰 <strong>Coverage days for {monthLabel}.</strong> This is exactly what you owe the insurance provider — the big total below should match their invoice.
        Only reservations where coverage was <strong>actually activated</strong> appear here. Cancelled, refunded-but-never-activated, and test bookings are excluded because the provider never turned coverage on for them.
        <br />
        <strong>No prices are shown on purpose</strong> — rates can change, days don't. You and the provider agree on the <strong>days</strong>; the dollars are settled on your call.
      </div>

      {/* Summary — the big numbers you match against the invoice */}
      <div style={{ display: 'flex', gap: '1rem', flexWrap: 'wrap', margin: '0 0 1.25rem' }}>
        {summary.map((s) => (
          <div key={s.tier} style={{ flex: '1 1 180px', background: '#111', border: '1px solid #333', borderRadius: 10, padding: '16px 18px' }}>
            <div style={{ fontSize: '0.8rem', color: '#10b981', textTransform: 'uppercase', letterSpacing: 1, fontWeight: 700 }}>{s.tier}</div>
            <div style={{ fontSize: '2rem', fontWeight: 800, color: '#fff', lineHeight: 1.1, marginTop: 4 }}>{s.days}</div>
            <div style={{ fontSize: '0.8rem', color: '#888' }}>coverage days · {s.rentals} {s.rentals === 1 ? 'rental' : 'rentals'}</div>
          </div>
        ))}
        <div style={{ flex: '1 1 180px', background: '#10b981', borderRadius: 10, padding: '16px 18px' }}>
          <div style={{ fontSize: '0.8rem', color: '#04331f', textTransform: 'uppercase', letterSpacing: 1, fontWeight: 700 }}>Total</div>
          <div style={{ fontSize: '2rem', fontWeight: 800, color: '#04331f', lineHeight: 1.1, marginTop: 4 }}>{data?.totalDays || 0}</div>
          <div style={{ fontSize: '0.8rem', color: '#04331f' }}>coverage days · {data?.totalRentals || 0} {(data?.totalRentals || 0) === 1 ? 'rental' : 'rentals'}</div>
        </div>
      </div>

      {/* TeqMobility bill reconciliation — appears only after a file is uploaded.
          Read-only: compares the invoice's days to your coverage days on screen. */}
      {teq && (
        <div style={{ margin: '0 0 1.5rem' }}>
          <h2 style={{ fontSize: '1.05rem', margin: '0 0 2px', color: '#111827' }}>
            🧾 TeqMobility Bill reconciliation
          </h2>
          <div style={{ color: '#374151', fontSize: '0.82rem', margin: '0 0 12px' }}>
            {teqFile ? <>Uploaded: <strong style={{ color: '#111827' }}>{teqFile}</strong>{' '}
              <button type="button" onClick={clearTeq} style={{ background: 'none', border: 'none', padding: 0, margin: '0 1px', color: '#dc2626', font: 'inherit', fontSize: '0.78rem', fontWeight: 600, textDecoration: 'underline', cursor: 'pointer' }}>Remove</button> · </> : null}
            matched by driver &amp; vehicle ·{' '}
            <span style={{ color: '#059669', fontWeight: 700 }}>{teq.counts.match} match</span> ·{' '}
            <span style={{ color: '#2563eb', fontWeight: 700 }}>{teq.counts.ahead} ahead</span> ·{' '}
            <span style={{ color: '#dc2626', fontWeight: 700 }}>{teq.counts.short} short</span>
            {teq.counts.missing ? <> · <span style={{ color: '#b45309', fontWeight: 700 }}>{teq.counts.missing} not on bill</span></> : null}
            {' '}· <span style={{ color: '#059669', fontWeight: 600 }}>saved on this device</span>
          </div>

          <div className="admin-table-wrap">
            <table className="admin-table">
              <thead>
                <tr>
                  <th>Reservation</th>
                  <th>Vehicle</th>
                  <th>Driver</th>
                  <th style={{ textAlign: 'center' }}>Your days</th>
                  <th style={{ textAlign: 'center' }}>TeqMobility days</th>
                  <th style={{ textAlign: 'center' }}>Result</th>
                </tr>
              </thead>
              <tbody>
                {teq.recon.map((r) => {
                  const st = STATUS_STYLE[r.status] || STATUS_STYLE.match;
                  const label = r.status === 'ahead' ? `${st.label} +${r.diff}`
                    : r.status === 'short' ? `${st.label} ${Math.abs(r.diff)}`
                      : st.label;
                  return (
                    <tr key={r.id} style={r.status === 'short' ? { background: 'rgba(239,68,68,.06)' } : undefined}>
                      <td><strong>{r.reservationId}</strong></td>
                      <td>{r.vehicle}</td>
                      <td>{r.driver || '—'}</td>
                      <td style={{ textAlign: 'center', fontWeight: 800 }}>{r.yourDays}</td>
                      <td style={{ textAlign: 'center', fontWeight: 800 }}>{r.teqDays == null ? '—' : r.teqDays}</td>
                      <td style={{ textAlign: 'center' }}>
                        <span style={{ display: 'inline-block', background: st.bg, color: st.fg, fontWeight: 800, fontSize: '0.72rem', padding: '4px 10px', borderRadius: 999, whiteSpace: 'nowrap' }}>{label}</span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {/* Bottom line — plain-English losses. Two numbers that matter:
              LOST (overstays, real money gone) and WATCHING (open trips that
              reconcile). "Short/ahead" day-count is demoted to a small bill-check
              line because the net is timing noise, not a loss. Same data as before. */}
          {(() => {
            // LOST = overstays: on the bill, never matched in your tab (money gone).
            const lostRows = teq.extra || [];
            const thisBillLoss = lostRows.reduce((s, x) => s + x.days, 0);
            // WATCHING = matched trips where your record is under — usually open
            // trips that reconcile when they close; a loss only if never paid.
            const watchRows = teq.recon
              .filter((r) => r.status === 'short')
              .map((r) => ({ driver: r.driver, days: Math.abs(r.diff) }));
            const watchDays = watchRows.reduce((s, w) => s + w.days, 0);
            const aheadTotal = teq.recon
              .filter((r) => r.status === 'ahead')
              .reduce((s, r) => s + Math.abs(r.diff), 0);
            // December-to-date overstay losses come from the saved running tally.
            const monthLoss = tally && typeof tally.lossDays === 'number' ? tally.lossDays : thisBillLoss;
            const allClear = thisBillLoss === 0 && watchRows.length === 0;
            const names = (arr) => arr.map((x) => x.driver).filter(Boolean).join(', ');
            return (
              <div style={{ marginTop: 14, background: '#111', border: '1px solid #333', borderRadius: 12, padding: '20px 22px', display: 'flex', flexWrap: 'wrap', gap: 24, alignItems: 'stretch', justifyContent: 'space-between' }}>
                {/* Left: the two numbers that matter */}
                <div style={{ display: 'flex', flexDirection: 'column', justifyContent: 'center', minWidth: 300 }}>
                  <div style={{ display: 'flex', gap: 28 }}>
                    <div>
                      <div style={{ fontSize: '0.7rem', color: '#9aa1ac', fontWeight: 700, letterSpacing: 1, textTransform: 'uppercase' }}>💸 This bill</div>
                      <div style={{ fontSize: '2.4rem', fontWeight: 800, color: thisBillLoss > 0 ? '#f87171' : '#10b981', lineHeight: 1 }}>{thisBillLoss}<span style={{ fontSize: '1.1rem', fontWeight: 700, color: thisBillLoss > 0 ? '#fca5a5' : '#6ee7b7' }}> day{thisBillLoss === 1 ? '' : 's'}</span></div>
                      <div style={{ fontSize: '0.78rem', color: '#f9fafb', fontWeight: 600, marginTop: 6 }}>{thisBillLoss > 0 ? names(lostRows) : 'no overstay losses'}</div>
                    </div>
                    <div style={{ width: 1, background: '#333' }} />
                    <div>
                      <div style={{ fontSize: '0.7rem', color: '#9aa1ac', fontWeight: 700, letterSpacing: 1, textTransform: 'uppercase' }}>📅 {monthLabel} to date</div>
                      <div style={{ fontSize: '2.4rem', fontWeight: 800, color: monthLoss > 0 ? '#f87171' : '#10b981', lineHeight: 1 }}>{monthLoss}<span style={{ fontSize: '1.1rem', fontWeight: 700, color: monthLoss > 0 ? '#fca5a5' : '#6ee7b7' }}> day{monthLoss === 1 ? '' : 's'}</span></div>
                      <div style={{ fontSize: '0.78rem', color: '#9aa1ac', fontWeight: 500, marginTop: 6 }}>overstay losses (saved)</div>
                    </div>
                  </div>
                  <div style={{ marginTop: 14, fontSize: '0.74rem', color: '#9aa1ac', borderTop: '1px solid #2a2a2a', paddingTop: 10 }}>
                    Bill check: your <strong style={{ color: '#d1d5db' }}>{teq.yourTotal}</strong> vs TeqMobility <strong style={{ color: '#d1d5db' }}>{teq.teqTotal}</strong>
                    {aheadTotal > 0 ? <span style={{ color: '#6b7280' }}> · {aheadTotal} day{aheadTotal === 1 ? '' : 's'} ahead (timing, evens out)</span> : null}
                  </div>
                </div>
                {/* Right: plain-English breakdown */}
                <div style={{ flex: '1 1 320px', background: allClear ? 'rgba(16,185,129,.1)' : 'rgba(239,68,68,.08)', border: `1px solid ${allClear ? 'rgba(16,185,129,.35)' : 'rgba(239,68,68,.3)'}`, borderRadius: 12, padding: '16px 18px', display: 'flex', flexDirection: 'column', gap: 12, justifyContent: 'center' }}>
                  {allClear ? (
                    <div style={{ color: '#10b981', fontWeight: 700, fontSize: '0.9rem' }}>✅ No losses on this bill — you and TeqMobility line up.</div>
                  ) : (
                    <>
                      {thisBillLoss > 0 && (
                        <div style={{ display: 'flex', gap: 10, alignItems: 'flex-start' }}>
                          <span style={{ fontSize: '1.05rem' }}>💸</span>
                          <div>
                            <div style={{ fontSize: '0.9rem', fontWeight: 800, color: '#f87171' }}>LOST: {thisBillLoss} day{thisBillLoss === 1 ? '' : 's'} — {names(lostRows)}</div>
                            <div style={{ fontSize: '0.76rem', color: '#9aa1ac', marginTop: 2 }}>Overstay — car stayed covered, renter never paid. This is real money gone.</div>
                          </div>
                        </div>
                      )}
                      {watchRows.length > 0 && (
                        <div style={{ display: 'flex', gap: 10, alignItems: 'flex-start' }}>
                          <span style={{ fontSize: '1.05rem' }}>👀</span>
                          <div>
                            <div style={{ fontSize: '0.9rem', fontWeight: 800, color: '#fbbf24' }}>WATCHING: {watchDays} day{watchDays === 1 ? '' : 's'} — {names(watchRows)}</div>
                            <div style={{ fontSize: '0.76rem', color: '#9aa1ac', marginTop: 2 }}>Trip still open. Clears itself when returned — only a loss if never paid.</div>
                          </div>
                        </div>
                      )}
                    </>
                  )}
                </div>
              </div>
            );
          })()}

          {teq.extra.length > 0 && (
            <div style={{ marginTop: 10, background: 'rgba(245,158,11,.1)', border: '1px solid rgba(245,158,11,.35)', borderRadius: 10, padding: '10px 14px', fontSize: '0.82rem', color: '#fbbf24' }}>
              ⚠️ On the TeqMobility bill but not in this month's tab (worth a look — different month, or a name that didn't match):{' '}
              {teq.extra.map((x, i) => <span key={x.driver}>{i > 0 ? ', ' : ''}<strong>{x.driver}</strong> ({x.days}d)</span>)}
            </div>
          )}

          <div style={{ marginTop: 12 }}>
            <button type="button" onClick={addToTally} disabled={tallyBusy}
              style={{ background: '#10b981', color: '#042f1f', border: 'none', borderRadius: 8, padding: '9px 16px', fontWeight: 800, fontSize: '0.85rem', cursor: tallyBusy ? 'default' : 'pointer', opacity: tallyBusy ? 0.7 : 1 }}>
              {tallyBusy ? 'Adding…' : '➕ Add this bill to the running tally'}
            </button>
          </div>

          <div style={{ marginTop: 8, fontSize: '0.75rem', color: '#4b5563' }}>
            Read-only comparison — your file is never uploaded or saved, and nothing here touches a booking, payment, coverage, or toll.
          </div>
        </div>
      )}

      {/* Running tally — permanent, server-stored log of the weekly bills added
          for this month, with month-to-date totals and overstay losses. Owner-only
          record-keeping; touches nothing in bookings/insurance/Stripe/tolls. */}
      {me?.isSuperAdmin && tally && (
        <div style={{ margin: '0 0 1.5rem' }}>
          <h2 style={{ fontSize: '1.05rem', margin: '0 0 2px', color: '#111827' }}>📊 Running Tally — Weekly Bills</h2>
          <div style={{ color: '#374151', fontSize: '0.82rem', margin: '0 0 12px' }}>
            Every weekly TeqMobility bill you add stacks up here for {MONTHS.find((x) => x.value === month)?.label || month} — month-to-date totals and running overstay losses, saved in the system.
          </div>
          {(!tally.entries || tally.entries.length === 0) ? (
            <div style={{ background: '#111', border: '1px solid #333', borderRadius: 10, padding: '14px 16px', color: '#9aa1ac', fontSize: '0.85rem' }}>
              No bills added yet. Upload a TeqMobility bill above, then click <strong style={{ color: '#fff' }}>"Add this bill to the running tally."</strong>
            </div>
          ) : (
            <>
              <div className="admin-table-wrap">
                <table className="admin-table">
                  <thead>
                    <tr><th>Bill</th><th>Billed days</th><th>Your days</th><th>💸 Lost (overstay)</th><th></th></tr>
                  </thead>
                  <tbody>
                    {tally.entries.map((e) => {
                      // Per-bill loss = the overstay ("extra") shortfalls only.
                      // Matched-short ("watching") days are open trips, not losses.
                      const lost = (e.shortfalls || []).filter((s) => s.kind === 'extra');
                      const lostDays = lost.reduce((s, x) => s + x.days, 0);
                      return (
                        <tr key={e._id}>
                          <td><strong>{e.label || 'Bill'}</strong></td>
                          <td style={{ color: '#6b7280' }}>{e.teqDays}</td>
                          <td style={{ color: '#6b7280' }}>{e.yourDays}</td>
                          <td style={{ color: lostDays > 0 ? '#dc2626' : '#059669', fontWeight: 800 }}>
                            {lostDays > 0
                              ? <>{lostDays} day{lostDays === 1 ? '' : 's'}<span style={{ display: 'block', fontSize: '0.72rem', color: '#9ca3af', fontWeight: 600 }}>{lost.map((x) => x.driver).filter(Boolean).join(', ')}</span></>
                              : '0'}
                          </td>
                          <td><button type="button" onClick={() => removeTallyEntry(e._id)} title="Remove from tally"
                            style={{ background: 'none', border: 'none', color: '#9ca3af', cursor: 'pointer', fontSize: '0.95rem' }}>&times;</button></td>
                        </tr>
                      );
                    })}
                    <tr style={{ background: '#f8fafc', fontWeight: 800 }}>
                      <td>Month to date</td>
                      <td>{tally.totals.teqDays}</td>
                      <td>{tally.totals.yourDays}</td>
                      <td style={{ color: (tally.lossDays || 0) > 0 ? '#dc2626' : '#059669' }}>{tally.lossDays || 0} day{(tally.lossDays || 0) === 1 ? '' : 's'}</td>
                      <td></td>
                    </tr>
                  </tbody>
                </table>
              </div>
              {tally.losses && tally.losses.length > 0 && (
                <div style={{ marginTop: 10, background: 'rgba(239,68,68,.08)', border: '1px solid rgba(239,68,68,.3)', borderRadius: 10, padding: '12px 16px', fontSize: '0.85rem', color: '#dc2626', display: 'flex', alignItems: 'center', gap: 12 }}>
                  <span style={{ fontSize: '1.5rem', fontWeight: 800 }}>{tally.lossDays}</span>
                  <span><strong>day{tally.lossDays === 1 ? '' : 's'} lost to overstays in {MONTHS.find((x) => x.value === month)?.label || month}</strong>{' · '}
                  {tally.losses.map((l, i) => <span key={l.driver}>{i > 0 ? ', ' : ''}{l.driver} ({l.days}d)</span>)}</span>
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* Detail — the proof behind the totals */}
      <div className="admin-table-wrap">
        <table className="admin-table">
          <thead>
            <tr>
              <th>Reservation</th>
              <th>Vehicle</th>
              <th>Driver</th>
              <th>State</th>
              <th>Coverage</th>
              <th>Days</th>
              <th>Trip</th>
              <th>Status</th>
              <th>Activated</th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 && !loading && (
              <tr><td colSpan="9"><div className="admin-empty">No covered reservations for {monthLabel}.</div></td></tr>
            )}
            {rows.map((r) => (
              <tr key={r.id}>
                <td><strong>{r.reservationId}</strong></td>
                <td>{r.vehicle}</td>
                <td>{r.driver || '—'}</td>
                <td>{r.state || '—'}</td>
                <td>{r.tier}</td>
                <td><strong>{r.days}</strong></td>
                <td>{fmtDate(r.startDate)} – {fmtDate(r.endDate)}</td>
                <td>{r.status}</td>
                <td>{r.activated ? '✓' : '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </AdminLayout>
  );
};

export default AdminInsurance;
