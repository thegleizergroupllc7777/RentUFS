import React, { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import axios from '../../config/axios';
import AdminLayout from './AdminLayout';
import { useAuth } from '../../context/AuthContext';

// A stat card. If `to` is provided, clicking it navigates to that admin tab
// (with a hover lift so it reads as clickable). Cards without `to` stay static.
const StatCard = ({ label, value, sublabel, to, alert }) => {
  const navigate = useNavigate();
  const [hover, setHover] = useState(false);
  const clickable = !!to;
  // Alert cards (e.g. overdue rentals) wear a persistent red ring; normal
  // clickable cards get a green ring only on hover.
  const ring = alert ? '#dc2626' : '#10b981';
  const glow = alert ? 'rgba(220,38,38,0.28)' : 'rgba(16,185,129,0.25)';
  const boxShadow = hover
    ? `0 0 0 2px ${ring}, 0 4px 14px ${glow}`
    : (alert ? `0 0 0 2px ${ring}` : undefined);
  return (
    <div
      className="admin-stat-card"
      onClick={clickable ? () => navigate(to) : undefined}
      onMouseEnter={clickable ? () => setHover(true) : undefined}
      onMouseLeave={clickable ? () => setHover(false) : undefined}
      role={clickable ? 'button' : undefined}
      tabIndex={clickable ? 0 : undefined}
      onKeyDown={clickable ? (e) => { if (e.key === 'Enter') navigate(to); } : undefined}
      title={clickable ? 'View details' : undefined}
      style={(clickable || alert) ? {
        cursor: clickable ? 'pointer' : 'default',
        transition: 'box-shadow 0.12s ease, transform 0.12s ease',
        transform: (clickable && hover) ? 'translateY(-1px)' : 'none',
        boxShadow
      } : undefined}
    >
      <div className="label">{label}</div>
      <div className="value">{value}</div>
      {sublabel && <div className="sublabel">{sublabel}</div>}
    </div>
  );
};

const formatCurrency = (n) =>
  new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 }).format(n || 0);

// ── ONE-TIME maintenance card: freeze renter-identity snapshots onto existing
// reservations. Self-contained so it's easy to remove once the backfill is done.
const BackfillCard = () => {
  const [step, setStep] = useState('idle'); // idle | previewed | running | done
  const [count, setCount] = useState(null);
  const [result, setResult] = useState(null);
  const [err, setErr] = useState('');

  const btnStyle = {
    background: '#10b981', color: '#fff', fontWeight: 700, fontSize: 14,
    padding: '10px 20px', borderRadius: 8, border: 'none', cursor: 'pointer'
  };

  const preview = async () => {
    setErr('');
    try {
      const { data } = await axios.post('/api/agreements/backfill-snapshots', { dryRun: true });
      setCount(data.toFreeze);
      setStep('previewed');
    } catch (e) { setErr(e.response?.data?.message || 'Failed to check.'); }
  };

  const run = async () => {
    setErr(''); setStep('running');
    try {
      const { data } = await axios.post('/api/agreements/backfill-snapshots', {});
      setResult(data);
      setStep('done');
    } catch (e) { setErr(e.response?.data?.message || 'Backfill failed.'); setStep('previewed'); }
  };

  return (
    <div style={{ border: '2px solid #10b981', borderRadius: 10, padding: '16px 18px', marginBottom: 20, background: '#f0fdf4' }}>
      <div style={{ fontWeight: 800, color: '#065f46', marginBottom: 4 }}>🧊 One-time: Freeze existing reservations</div>
      <div style={{ color: '#374151', fontSize: 14, marginBottom: 12 }}>
        Locks a permanent copy of each renter's ID onto every existing reservation (new ones freeze automatically). Run once — it's safe and only adds data.
      </div>
      {err && <div style={{ color: '#b91c1c', marginBottom: 8 }}>{err}</div>}
      {step === 'idle' && (
        <button onClick={preview} style={btnStyle}>Check how many</button>
      )}
      {step === 'previewed' && (
        <div>
          <div style={{ marginBottom: 10, color: '#111827' }}>
            This will freeze <strong>{count}</strong> existing reservation(s). Nothing has changed yet.
          </div>
          <button onClick={run} style={btnStyle}>Freeze them now</button>
        </div>
      )}
      {step === 'running' && <div style={{ color: '#065f46' }}>Freezing… please wait.</div>}
      {step === 'done' && result && (
        <div style={{ color: '#065f46', fontWeight: 600 }}>✅ {result.message}</div>
      )}
    </div>
  );
};

const AdminDashboard = () => {
  const { user: me } = useAuth();
  const [stats, setStats] = useState(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    try {
      const { data } = await axios.get('/api/admin/stats');
      setStats(data);
    } catch (err) {
      setError(err.response?.data?.message || 'Failed to load stats');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  return (
    <AdminLayout title="Admin Dashboard" subtitle="Overview of platform activity" onRefresh={load}>
      <BackfillCard />
      {error && <div className="admin-error">{error}</div>}
      {loading && <div className="admin-empty">Loading...</div>}
      {stats && (
        <>
          <h3 style={{ marginBottom: '0.75rem', color: '#374151' }}>Bookings</h3>
          <div className="admin-stats-grid">
            <StatCard label="Total" value={stats.bookings.total} to="/admin/bookings" />
            <StatCard label="Today" value={stats.bookings.today} to="/admin/bookings" />
            <StatCard label="This Week" value={stats.bookings.thisWeek} to="/admin/bookings" />
            <StatCard label="This Month" value={stats.bookings.thisMonth} to="/admin/bookings" />
            <StatCard label="Currently Active" value={stats.bookings.active} sublabel="In progress now" to="/admin/bookings?status=active" />
          </div>

          {/* Revenue is OWNER-ONLY. The server only sends these numbers to the
              owner (super admin), so staff admins never see the money figures. */}
          {me?.isSuperAdmin && stats.revenue && (
            <>
              <h3 style={{ margin: '1.5rem 0 0.75rem', color: '#374151' }}>Revenue</h3>
              <div className="admin-stats-grid">
                <StatCard label="Total Booked" value={formatCurrency(stats.revenue.total)} sublabel="All paid bookings" />
                <StatCard label="Platform Revenue" value={formatCurrency(stats.revenue.platform)} sublabel="Fees collected" />
              </div>
            </>
          )}

          {/* Late Returns alert — operational, shown to all admins (staff help
              chase overdue renters). Links to the shared Late Returns tab. */}
          {stats.bookings.overdue > 0 && (
            <>
              <h3 style={{ margin: '1.5rem 0 0.75rem', color: '#374151' }}>Attention</h3>
              <div className="admin-stats-grid">
                <StatCard
                  label="Late Returns"
                  value={stats.bookings.overdue}
                  sublabel="Overdue now — tap to review"
                  to="/admin/late-returns"
                  alert
                />
              </div>
            </>
          )}

          <h3 style={{ margin: '1.5rem 0 0.75rem', color: '#374151' }}>Users & Fleet</h3>
          <div className="admin-stats-grid">
            <StatCard label="Total Users" value={stats.users.total} to="/admin/users" />
            <StatCard label="Drivers" value={stats.users.drivers} to="/admin/users?type=driver" />
            <StatCard label="Hosts" value={stats.users.hosts} to="/admin/users?type=host" />
            <StatCard label="Vehicles" value={stats.vehicles.total} sublabel={`${stats.vehicles.active} active`} to="/admin/vehicles" />
          </div>
        </>
      )}
    </AdminLayout>
  );
};

export default AdminDashboard;
