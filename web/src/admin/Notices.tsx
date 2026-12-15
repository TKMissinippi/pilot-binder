import { useState } from 'react';
import { api } from '../api';
import { navigate } from '../router';
import { Loading, fmtTime, useLoad } from '../ui';

export interface Notice { id: number; subject: string; body: string; created_at: string; read_at: string | null; link: string | null }

/** The signed-in person's notices. Approvals and forms (what is new in the queue, forms waiting for their signature,
 *  the result of what they sent in) are kept apart from expiry reminders and alerts, so they are not lost among
 *  them. Opening one marks it read and goes where it points. */
export function Notices({ onRead }: { onRead: () => void }) {
  const list = useLoad(() => api.get<Notice[]>('/my/notifications'));
  const [tab, setTab] = useState<'approvals' | 'flights' | 'reminders'>('approvals');
  async function open(n: Notice) {
    if (!n.read_at) {
      await api.post(`/notifications/${n.id}/read`).catch(() => {});
      list.setData((l) => l?.map((x) => (x.id === n.id ? { ...x, read_at: new Date().toISOString() } : x)) ?? null);
      onRead();
    }
    if (n.link) navigate(n.link);
  }
  async function readAll() {
    await api.post('/my/notifications/read-all').catch(() => {});
    list.reload(); onRead();
  }
  if (!list.data) return <Loading error={list.error} />;
  // Rotation flights not booked yet (lib/rotationReminders.ts) open the Rotations page.
  const isFlight = (n: Notice) => !!n.link?.startsWith('/rotations');
  const approvals = list.data.filter((n) => n.link && !isFlight(n));
  const flights = list.data.filter(isFlight);
  const reminders = list.data.filter((n) => !n.link);
  const shown = tab === 'approvals' ? approvals : tab === 'flights' ? flights : reminders;
  const unread = (l: Notice[]) => l.filter((n) => !n.read_at).length;
  const tabBtn = (id: typeof tab, label: string, l: Notice[]) => (
    <button role="tab" aria-selected={tab === id} className={`btn${tab === id ? ' primary' : ''}`} onClick={() => setTab(id)}>
      {label}{unread(l) > 0 && <span className="tab-count">{unread(l)}</span>}
    </button>
  );
  return (
    <div>
      <div className="row between" style={{ alignItems: 'center' }}>
        <h1>Notifications</h1>
        {unread(list.data) > 0 && <button className="btn" onClick={readAll}>Mark all read</button>}
      </div>
      <div className="row" role="tablist" style={{ margin: '12px 0' }}>
        {tabBtn('approvals', 'Approvals and forms', approvals)}
        {flights.length > 0 && tabBtn('flights', 'Flights to book', flights)}
        {tabBtn('reminders', 'Expiry reminders and alerts', reminders)}
      </div>
      {!shown.length ? <p className="muted">Nothing yet.</p> : (
        <ul className="notice-list" data-testid="notices">
          {shown.map((n) => (
            <li key={n.id} className={n.read_at ? '' : 'unread'}>
              <button onClick={() => open(n)}>
                <b>{!n.read_at && <i className="dot" aria-label="Unread" />}{n.subject}</b>
                <span className="notice-body">{n.body}</span>
                <span className="muted small">{fmtTime(n.created_at)}{n.link ? ' · Open ›' : ''}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
