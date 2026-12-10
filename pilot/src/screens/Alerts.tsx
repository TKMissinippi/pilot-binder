import { useEffect, useState } from 'react';
import { api, ApiError, type Notice } from '../api';
import { disablePush, enablePush, pushState, syncPush, PUSH_TEXT, type PushState } from '../push';
import { Header, Loading, errText, fmtWhen, useLoad } from '../ui';
import { navigate } from '../router';

export function AlertsScreen({ onRead }: { onRead: () => void }) {
  const list = useLoad(() => api.get<Notice[]>('/my/notifications'));
  const [push, setPush] = useState<PushState | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  useEffect(() => { pushState().then(setPush, () => setPush('unsupported')); }, []);

  async function toggle() {
    setBusy(true); setMsg(null);
    try { setPush(push === 'on' ? await disablePush() : await enablePush()); } catch (e) { setMsg(errText(e)); } finally { setBusy(false); }
  }
  async function test() {
    setBusy(true); setMsg(null);
    try {
      await syncPush(); // re-registers this phone first if the server had lost it
      const r = await api.post<{ sent: number }>('/my/push/test');
      setMsg(r.sent ? 'Test sent. It should appear on this phone in a few seconds.' : 'This phone could not be reached. Switch notifications off and on again, then send another test.');
    } catch (e) {
      setMsg(e instanceof ApiError && e.status === 429 ? 'You have sent several tests in a row. Wait a few minutes, then try again.' : errText(e));
    } finally { setBusy(false); }
  }
  async function readAll() {
    await api.post('/my/notifications/read-all').catch(() => {});
    list.reload(); onRead();
  }
  async function open(n: Notice) {
    if (!n.read_at) {
      await api.post(`/notifications/${n.id}/read`).catch(() => {});
      list.setData((l) => l?.map((x) => (x.id === n.id ? { ...x, read_at: new Date().toISOString() } : x)) ?? null);
      onRead();
    }
    // An approval result opens what was sent in, in this app; a staff page (the approval queue) opens the office site.
    // A course reminder opens the item the course is for.
    if (n.link?.startsWith('/pilot/')) navigate(n.link.slice('/pilot'.length));
    else if (n.link?.startsWith('/sent')) navigate(n.link);
    else if (n.link) location.assign(n.link);
  }

  const unread = list.data?.filter((n) => !n.read_at).length ?? 0;
  return (
    <div className="screen">
      <Header title="Reminders" />
      <section className="card">
        <div className="row between">
          <h2>Phone notifications</h2>
          {push && ['on', 'off'].includes(push) && (
            <button className={`switch ${push === 'on' ? 'on' : ''}`} role="switch" aria-checked={push === 'on'} onClick={toggle} disabled={busy} aria-label="Phone notifications"><span /></button>
          )}
        </div>
        <p className="muted small" data-testid="push-state">{push ? PUSH_TEXT[push] : 'Checking…'}</p>
        {push === 'on' && <button className="btn small" onClick={test} disabled={busy}>Send a test</button>}
        {msg && <p className="small" role="status">{msg}</p>}
      </section>
      <div className="row between">
        <h2 className="section-title">Messages</h2>
        {unread > 0 && <button className="btn link" onClick={readAll}>Mark all read</button>}
      </div>
      {!list.data ? <Loading error={list.error} onRetry={list.reload} /> : !list.data.length ? (
        <p className="muted center">No messages yet. You will get one here before anything expires, and when something you sent is approved or sent back.</p>
      ) : (
        <ul className="list notices">
          {list.data.map((n) => (
            <li key={n.id} className={n.read_at ? '' : 'unread'}>
              <button className="notice" onClick={() => open(n)}>
                <span className="row-title">{!n.read_at && <i className="dot" aria-label="Unread" />}{n.subject}</span>
                <span className="notice-body">{n.body}</span>
                <span className="row-sub">{fmtWhen(n.created_at)}{n.link ? ' · Open ›' : ''}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
