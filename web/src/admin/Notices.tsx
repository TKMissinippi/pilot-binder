import { api } from '../api';
import { navigate } from '../router';
import { Loading, daysText, fmt, todayIso, useLoad } from '../ui';
import { NavIcon } from './navIcons';
import { useKept } from './useKept';
import './notices.css';

export interface Notice {
  id: number; subject: string; body: string; created_at: string; read_at: string | null; link: string | null;
  /** An expiry reminder (or a new requirement, with no date): whose, and which item. */
  about: { pilotId: number; pilot: string; itemId: number; item: string; expiresOn: string | null; message?: string | null } | null;
  /** The same reminder from other rules, shown as one line. */
  also?: number[];
}
type Tab = 'inbox' | 'flights' | 'expiry';
const TABS: [Tab, string, string][] = [
  ['inbox', 'Inbox', 'No notifications.'],
  ['flights', 'Flights to book', 'No flights to book.'],
  ['expiry', 'Expiry reminders', 'No expiry reminders.'],
];
/** Expiry reminders and rotation flights (lib/rotationReminders.ts) come in numbers, so each has its own tab and never
 *  buries what was sent back, needs a signature or went wrong. */
export const tabOf = (n: Notice): Tab => (n.about ? 'expiry' : n.link?.startsWith('/rotations') ? 'flights' : 'inbox');

/** The picture beside a notice: the menu's own icon for the screen it opens, or how the approval went. */
function look(n: Notice): { icon: string; tone: string } {
  if (n.about) return { icon: '/calendar', tone: n.about.expiresOn && n.about.expiresOn <= todayIso() ? 'bad' : '' };
  if (/^(Sent back|Not approved|Late)/.test(n.subject)) return { icon: 'back', tone: 'bad' };
  if (/^Approved/.test(n.subject)) return { icon: 'done', tone: 'ok' };
  if (!n.link) return { icon: 'alert', tone: 'warn' };
  const at = `/${n.link.split('/')[1].split('?')[0]}`;
  return { icon: at === '/sent' ? '/approvals' : at === '/pilots' ? '/library' : at === '/pilot' ? '/forms' : at, tone: '' };
}
const OWN: Record<string, string> = { done: 'M5 12.5l4.5 4.5L19 7.5', back: 'M9 6L4 11l5 5M4 11h10a6 6 0 0 1 6 6v1', alert: 'M12 4l9 16H3zM12 10v4.5M12 17.2v.1' };
const Icon = ({ name }: { name: string }) => (OWN[name]
  ? <svg className="nav-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={OWN[name]} /></svg>
  : <NavIcon path={name} />);

/** The message without the line telling people where to go: pressing the notice goes there. */
const bodyOf = (n: Notice) => (n.link ? n.body.split('\n').filter((l) => !/^(Fix what is asked|Open it from)/.test(l)).join('\n').trim() : n.body);

const localDay = (at: string) => { const d = new Date(at); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const daysUntil = (d: string) => Math.round((Date.parse(d) - Date.parse(todayIso())) / 86_400_000);
const dayName = (d: string) => (daysUntil(d) === 0 ? 'Today' : daysUntil(d) === -1 ? 'Yesterday' : fmt(d));
const clock = (at: string) => new Date(at).toLocaleTimeString('en-CA', { hour: 'numeric', minute: '2-digit' });

/** Two reminders can pick the same item on the same morning (it runs out, and it is overdue): one line, not two. Unread
 *  while any of them is. */
function once(list: Notice[]) {
  const seen = new Map<string, Notice>();
  return list.reduce<Notice[]>((out, n) => {
    const k = n.about && `${localDay(n.created_at)}|${n.about.pilotId}|${n.about.itemId}|${n.about.expiresOn}|${n.about.message ?? ''}`;
    const first = k ? seen.get(k) : undefined;
    if (first) { first.also!.push(n.id); if (!n.read_at) first.read_at = null; return out; }
    const line = { ...n, also: [] };
    if (k) seen.set(k, line);
    return [...out, line];
  }, []);
}
const idsOf = (n: Notice) => [n.id, ...(n.also ?? [])];

/** The signed-in person's notifications, newest first under the day they came. Opening one marks it read and goes
 *  where it points. */
export function Notices({ onRead }: { onRead: () => void }) {
  const list = useLoad(() => api.get<Notice[]>('/my/notifications'));
  const [tab, setTab] = useKept<Tab>('tab', 'inbox');
  const [unreadOnly, setUnreadOnly] = useKept('unread', false);
  if (!list.data) return <Loading error={list.error} />;
  const all = once(list.data);
  const unread = (t: Tab) => all.filter((n) => tabOf(n) === t && !n.read_at);
  const tabs = TABS.filter(([t]) => t !== 'flights' || all.some((n) => tabOf(n) === 'flights'));
  const shown = all.filter((n) => tabOf(n) === tab && (!unreadOnly || !n.read_at));
  const days = [...new Set(shown.map((n) => localDay(n.created_at)))];

  const mark = (ids: number[]) => { list.setData((l) => l?.map((x) => (ids.includes(x.id) ? { ...x, read_at: x.read_at ?? new Date().toISOString() } : x)) ?? null); onRead(); };
  async function open(n: Notice) {
    if (!n.read_at) { await Promise.all(idsOf(n).map((id) => api.post(`/notifications/${id}/read`))).catch(() => {}); mark(idsOf(n)); }
    if (n.link?.startsWith('/pilot/')) location.assign(n.link); // their own binder is a separate app
    else if (n.link) navigate(n.link);
    else if (n.about) navigate(`/pilots/${n.about.pilotId}?item=${n.about.itemId}`);
  }
  async function readAll() {
    const ids = unread(tab).flatMap(idsOf);
    try { await api.post('/my/notifications/read-all', { ids }); mark(ids); } catch { list.reload(); }
  }

  return (
    <div className="inbox">
      <h1>Notifications</h1>
      <div className="tabs" role="tablist" aria-label="Notifications">
        {tabs.map(([t, label]) => (
          <button key={t} role="tab" aria-selected={tab === t} className={tab === t ? 'on' : ''} onClick={() => { setTab(t); setUnreadOnly(false); }}>
            {label}{unread(t).length > 0 && <span className="count">{unread(t).length}</span>}
          </button>
        ))}
      </div>
      <div className="inbox-bar">
        <button className={`chip ${unreadOnly ? 'on' : ''}`} aria-pressed={unreadOnly} onClick={() => setUnreadOnly(!unreadOnly)}>Unread only</button>
        {unread(tab).length > 0 && <button className="btn small" onClick={readAll}>Mark all read</button>}
      </div>
      {!shown.length ? <div className="card inbox-none muted">{unreadOnly ? 'Nothing unread.' : TABS.find(([t]) => t === tab)![2]}</div> : (
        <div className="card inbox-list" data-testid="notices" key={tab}>
          {days.map((d) => (
            <section key={d} aria-label={dayName(d)}>
              <h2>{dayName(d)}</h2>
              <ul>
                {shown.filter((n) => localDay(n.created_at) === d).map((n) => {
                  const l = look(n);
                  const a = n.about;
                  return (
                    <li key={n.id}>
                      <button className={`list-row inbox-row${n.read_at ? '' : ' unread'}`} onClick={() => open(n)}>
                        <span className={`inbox-icon ${l.tone}`}><Icon name={l.icon} /></span>
                        <span className="inbox-text">
                          <b>{a ? a.item : n.subject}</b>
                          <span className="inbox-body">{a?.message ? a.message : a ? <>{a.pilot}, <span className={l.tone}>{a.expiresOn ? `${l.tone ? 'expired' : 'expires'} ${fmt(a.expiresOn)} (${daysText(daysUntil(a.expiresOn))})` : 'new requirement'}</span></> : bodyOf(n)}</span>
                        </span>
                        <time className="small muted" dateTime={n.created_at}>{clock(n.created_at)}</time>
                        {n.read_at ? <span /> : <i className="inbox-dot" role="img" aria-label="Unread" />}
                      </button>
                    </li>
                  );
                })}
              </ul>
            </section>
          ))}
        </div>
      )}
    </div>
  );
}
