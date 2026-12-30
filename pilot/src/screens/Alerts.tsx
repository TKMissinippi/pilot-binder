import { useEffect, useState } from 'react';
import { api, ApiError, type Notice } from '../api';
import { disablePush, enablePush, pushState, syncPush, PUSH_TEXT, type PushState } from '../push';
import { Header, Loading, errText, useLoad } from '../ui';
import { Tile, type IconName } from '../icons';
import { dayText } from './Sent';
import { navigate } from '../router';

/** A message's icon, from what it opens and the words the server starts it with. */
function look(n: Notice): { i: IconName; tone: 'navy' | 'bad' | 'warn' | 'ok' } {
  if (/^(Sent back|Not approved|Overdue)/i.test(n.subject)) return { i: 'back', tone: 'bad' };
  if (/^Approved/i.test(n.subject)) return { i: 'check', tone: 'ok' };
  if (/^Training /i.test(n.subject)) return { i: 'calendar', tone: 'navy' };
  if (/reading|\/read\//.test(n.link ?? '')) return { i: 'read', tone: 'navy' };
  if (/^Please sign/i.test(n.subject) || /sign|form/.test(n.link ?? '')) return { i: 'sign', tone: 'navy' };
  return { i: 'clock', tone: 'warn' };
}
const clock = (d: string) => new Date(d).toLocaleTimeString('en-CA', { hour: 'numeric', minute: '2-digit' });

export function AlertsScreen({ onRead, opens }: { onRead: () => void; /** The item is in this pilot's binder. */ opens: (itemId: number) => boolean }) {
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
      setMsg(r.sent ? 'Test sent' : 'This phone could not be reached. Switch notifications off and on again, then send another test.');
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
    // A course reminder opens the item the course is for, and so does an expiry reminder (it has no link of its own).
    if (n.link?.startsWith('/pilot/')) navigate(n.link.slice('/pilot'.length));
    else if (n.link && /^\/(sent|my-reading)(\/|$)/.test(n.link)) navigate(n.link);
    else if (n.link) location.assign(n.link);
    else if (n.about && opens(n.about.itemId)) navigate(`/item/${n.about.itemId}`);
    else if (/^Please sign/i.test(n.subject)) navigate('/'); // sent before these had a link: the form is on the To do list
  }

  const days: [string, Notice[]][] = [];
  for (const x of list.data ?? []) {
    const d = dayText(x.created_at).replace(/^./, (c) => c.toUpperCase());
    if (days.at(-1)?.[0] === d) days.at(-1)![1].push(x); else days.push([d, [x]]);
  }
  const unread = list.data?.filter((n) => !n.read_at).length ?? 0;
  return (
    <div className="screen alerts">
      <Header title="Reminders" right={unread > 0 ? <button className="btn link" onClick={readAll}>Mark all read</button> : undefined} />
      {!list.data ? <Loading error={list.error} onRetry={list.reload} /> : !list.data.length ? (
        <div className="empty"><Tile i="alerts" tone="grey" /><p>No messages</p></div>
      ) : days.map(([d, ns]) => (
        <section key={d} className="group">
          <h2 className="sec-title">{d}</h2>
          <ul className="list notices">
            {ns.map((n) => {
              const l = look(n);
              return (
                <li key={n.id} className={n.read_at ? '' : 'unread'}>
                  <button className="list-row notice" onClick={() => open(n)}>
                    <Tile i={l.i} tone={l.tone} />
                    <span className="grow"><span className="row-title">{n.subject}</span><span className="notice-body">{n.body}</span></span>
                    <span className="notice-at">{clock(n.created_at)}{!n.read_at && <i className="dot" aria-label="Unread" />}</span>
                  </button>
                </li>
              );
            })}
          </ul>
        </section>
      ))}
      <section className="card">
        <div className="row between nowrap">
          <div className="grow"><h2>Phone notifications</h2><p className="muted small" data-testid="push-state">{push ? PUSH_TEXT[push] : 'Checking…'}</p></div>
          {push && ['on', 'off'].includes(push) && (
            <button className={`switch ${push === 'on' ? 'on' : ''}`} role="switch" aria-checked={push === 'on'} onClick={toggle} disabled={busy} aria-label="Phone notifications"><span /></button>
          )}
        </div>
        {push === 'on' && <button className="btn small" onClick={test} disabled={busy}>Send a test</button>}
        {msg && <p className="small" role="status">{msg}</p>}
      </section>
    </div>
  );
}
