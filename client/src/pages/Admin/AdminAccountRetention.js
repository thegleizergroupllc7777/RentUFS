import React, { useCallback, useEffect, useState } from 'react';
import axios from '../../config/axios';
import AdminLayout from './AdminLayout';
import { useAuth } from '../../context/AuthContext';

// Owner-only page: review users who have REQUESTED account deletion.
// Approve = ARCHIVE the account (record is KEPT — read-only, greyed out — so
// past bookings, rental agreements and license snapshots stay available for
// legal/insurance; the record is NEVER erased). Cancel = reactivate the account.
// READ-ONLY until an admin acts; it never touches bookings, payments, insurance,
// tolls or any external API. The list is empty until the user-facing request
// flow is enabled, so there is nothing to act on yet.
const AdminAccountRetention = () => {
  const { user: me } = useAuth();
  const [pending, setPending] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [busyId, setBusyId] = useState(null); // id currently being approved/cancelled
  const [message, setMessage] = useState('');

  const load = useCallback(async () => {
    setLoading(true); setError('');
    try {
      const { data } = await axios.get('/api/admin/pending-deletions');
      setPending(data.pending || []);
    } catch (err) {
      setError(err.response?.data?.message || 'Failed to load pending deletions');
    } finally { setLoading(false); }
  }, []);

  useEffect(() => { if (me?.isSuperAdmin) load(); }, [me, load]);

  const approve = async (u) => {
    if (!window.confirm(
      `Approve deletion for ${u.firstName} ${u.lastName} (${u.email})?\n\n` +
      `This ARCHIVES the account: the user can no longer log in, but their record ` +
      `— past bookings, rental agreements and license snapshots — is KEPT and stays ` +
      `viewable. Nothing is erased.`
    )) return;
    setBusyId(u._id); setError(''); setMessage('');
    try {
      await axios.post(`/api/admin/pending-deletions/${u._id}/approve`);
      setMessage(`Archived ${u.email}.`);
      setPending((list) => list.filter((x) => x._id !== u._id));
    } catch (err) {
      setError(err.response?.data?.message || 'Failed to archive account');
    } finally { setBusyId(null); }
  };

  const cancel = async (u) => {
    if (!window.confirm(
      `Cancel the deletion request for ${u.firstName} ${u.lastName} (${u.email})?\n\n` +
      `This REACTIVATES the account — they can log in again as normal.`
    )) return;
    setBusyId(u._id); setError(''); setMessage('');
    try {
      await axios.post(`/api/admin/pending-deletions/${u._id}/cancel`);
      setMessage(`Reactivated ${u.email}.`);
      setPending((list) => list.filter((x) => x._id !== u._id));
    } catch (err) {
      setError(err.response?.data?.message || 'Failed to cancel request');
    } finally { setBusyId(null); }
  };

  const fmtDate = (d) => d ? new Date(d).toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' }) : '—';

  const card = { background: '#fff', border: '1px solid #e5e7eb', borderRadius: 12, padding: '20px 22px', marginBottom: 18, maxWidth: 820 };
  const btnApprove = { background: '#dc2626', color: '#fff', border: 'none', borderRadius: 8, padding: '9px 16px', fontWeight: 700, cursor: 'pointer' };
  const btnCancel = { background: '#fff', color: '#374151', border: '1px solid #d1d5db', borderRadius: 8, padding: '9px 16px', fontWeight: 600, cursor: 'pointer' };

  return (
    <AdminLayout
      title="Account & Retention"
      subtitle="Review and process account-deletion requests. Approving archives the record — it is kept, never erased."
      onRefresh={load}
    >
      {!me?.isSuperAdmin ? (
        <div style={card}>Owner access required.</div>
      ) : (
        <>
          {error && <div style={{ ...card, borderColor: '#fecaca', background: '#fef2f2', color: '#991b1b' }}>{error}</div>}
          {message && <div style={{ ...card, borderColor: '#a7f3d0', background: '#ecfdf5', color: '#065f46' }}>{message}</div>}

          <div style={card}>
            <h3 style={{ marginTop: 0, marginBottom: 6 }}>Pending deletion requests</h3>
            <p style={{ color: '#6b7280', fontSize: '0.9rem', marginTop: 0 }}>
              When a user requests to delete their account, they appear here for your review.
              <strong> Approve</strong> archives the record (kept &amp; read-only); <strong>Cancel</strong> reactivates the account.
            </p>

            {loading ? (
              <p style={{ color: '#6b7280' }}>Loading…</p>
            ) : pending.length === 0 ? (
              <div style={{ background: '#f9fafb', border: '1px solid #e5e7eb', borderRadius: 10, padding: '28px 20px', textAlign: 'center', color: '#6b7280' }}>
                ✅ No pending deletion requests.
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
                {pending.map((u) => (
                  <div key={u._id} style={{ border: '1px solid #e5e7eb', borderRadius: 10, padding: '16px 18px', display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: 14 }}>
                    <div style={{ minWidth: 240 }}>
                      <div style={{ fontWeight: 700, fontSize: '1rem' }}>
                        {u.firstName} {u.lastName}
                        <span style={{ marginLeft: 8, fontSize: '0.72rem', fontWeight: 600, color: '#6b7280', textTransform: 'uppercase', letterSpacing: '0.04em' }}>{u.userType}</span>
                      </div>
                      <div style={{ color: '#4b5563', fontSize: '0.88rem', marginTop: 2 }}>{u.email}{u.phone ? ` · ${u.phone}` : ''}</div>
                      <div style={{ color: '#9ca3af', fontSize: '0.8rem', marginTop: 4 }}>
                        Requested {fmtDate(u.requestedAt)} · Member since {fmtDate(u.createdAt)}
                      </div>
                      {u.reason ? (
                        <div style={{ color: '#6b7280', fontSize: '0.82rem', marginTop: 6, fontStyle: 'italic' }}>“{u.reason}”</div>
                      ) : null}
                    </div>
                    <div style={{ display: 'flex', gap: 10 }}>
                      <button style={{ ...btnCancel, opacity: busyId === u._id ? 0.6 : 1 }} onClick={() => cancel(u)} disabled={busyId === u._id}>
                        Cancel request
                      </button>
                      <button style={{ ...btnApprove, opacity: busyId === u._id ? 0.6 : 1 }} onClick={() => approve(u)} disabled={busyId === u._id}>
                        {busyId === u._id ? 'Working…' : 'Approve &amp; archive'}
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div style={{ ...card, background: '#f9fafb' }}>
            <h4 style={{ marginTop: 0, marginBottom: 8 }}>What “archive” means</h4>
            <ul style={{ color: '#4b5563', fontSize: '0.88rem', lineHeight: 1.6, margin: 0, paddingLeft: 18 }}>
              <li>The account can no longer log in and drops off the active lists.</li>
              <li>The full record is <strong>kept</strong> — bookings, rental agreements and frozen license snapshots stay available to you and to hosts.</li>
              <li>Nothing is ever erased, so you can always look up a past renter for legal or insurance needs.</li>
              <li>Changed their mind? <strong>Cancel</strong> puts the account right back to normal.</li>
            </ul>
          </div>
        </>
      )}
    </AdminLayout>
  );
};

export default AdminAccountRetention;
