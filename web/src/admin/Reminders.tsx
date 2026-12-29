import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api';
import { navigate } from '../router';
import type { PilotRow, TagInfo, TrainingItem } from '../types';
import { Flash, Loading, useAction, useLoad, fmt, fmtShort } from '../ui';
import { jobTags } from '../tags';
import { NavIcon } from './navIcons';
import './reminders.css';

// Reminders: what goes out (one table), Today (who gets what this morning) and Sent emails (grouped by
// morning, with the email itself beside the list). Each person still gets one email a morning, and nobody
// hears about the same thing twice: the rules themselves are unchanged.

interface Rule { id: number; name: string; scope_type: string; scope_value: string | null; days_before: number[]; overdue_every_days: number | null; recipients: string[]; channels: string[]; message: string; active: boolean }
interface Person { userId: number; name: string; role: string; emailItems: number; appItems: number; alreadySent: number; email: { subject: string; body: string } | null; emailStatus: string | null }
interface EmailRow { id: number; recipient: string; name: string | null; subject: string; body: string; created_at: string; sent_at: string | null; status: string; error: string | null; attempts: number; rule: string | null; kind: 'summary' | 'notice' }
interface EmailLog { demo: boolean; configured: boolean; emails: EmailRow[] }
interface Settings { reminderHour: number; emailApproversQueue: boolean; emailSendersResults: boolean }
interface CourseDefaults { remindDays: number[]; lateEvery: number }

// 'pilot' is the person the item belongs to: a pilot, a medic, a mechanic...
const ROLE: Record<string, string> = { pilot: 'Staff member', chief_pilot: 'Chief pilot', training_captain: 'Training captain', admin: 'Admin' };
const WHO: [string, string][] = [['pilot', 'The person'], ['chief_pilot', 'Chief pilot'], ['training_captain', 'Training captain'], ['admin', 'Admin']];
const BY: [string, string][] = [['email', 'Email'], ['app', 'In the app']];
const DAYS = [120, 90, 60, 45, 30, 14, 7, 0];
const KINDS: [string, string][] = [['recurrent', 'Recurring training'], ['medical', 'Medicals'], ['document', 'Licences and documents'], ['initial', 'Initial training'], ['evidence', 'Proof on file'], ['confirm', 'Confirmations']];
const FOR: [string, string][] = [['all', 'All items'], ['tag', 'One job or tag'], ['item', 'One item'], ['rule', 'One kind of item'], ['assigned', 'New items added']];
// The message's words, shown as [Item] instead of {item}.
const WORDS: [string, string][] = [['item', 'Item'], ['pilot', 'Name'], ['date', 'Date'], ['days', 'Days left'], ['section', 'Section'], ['todo', 'What to do']];
const toWords = (m: string) => m.replace(/\{expiry\}/g, '{date}').replace(/\{(\w+)\}/g, (x, k) => { const w = WORDS.find(([c]) => c === k); return w ? `[${w[1]}]` : x; });
const toCodes = (m: string) => m.replace(/\[([^\]]+)\]/g, (x, w) => { const c = WORDS.find(([, l]) => l.toLowerCase() === String(w).toLowerCase()) ?? (/^pilot$/i.test(w) ? WORDS[1] : undefined); return c ? `{${c[0]}}` : x; }); // [Pilot] still works
const BLANK: Omit<Rule, 'id'> = { name: '', scope_type: 'all', scope_value: null, days_before: [30, 7], overdue_every_days: null, recipients: ['pilot'], channels: ['email', 'app'], message: '{item} for {pilot} expires on {date} ({days}). {todo}', active: true };
// A new item has no date yet, so it starts from its own words.
const NEW_ITEM = '{item} has been added to your requirements ({section}). {todo}';
const hourLabel = (h: number) => (h === 0 ? 'Midnight' : h === 12 ? 'Noon' : `${h % 12}:00 ${h < 12 ? 'a.m.' : 'p.m.'}`);
const list = (xs: string[]) => xs.join(', ');

function whenText(r: Rule) {
  if (r.scope_type === 'assigned') return 'Next morning';
  const before = r.days_before.filter((d) => d > 0).sort((a, b) => b - a);
  const parts = [before.length ? `${before.join(', ')} days before` : '', r.days_before.includes(0) ? 'on the day' : ''].filter(Boolean);
  const late = r.overdue_every_days ? `every ${r.overdue_every_days} days` : '';
  if (!parts.length) return late ? `Every ${r.overdue_every_days} days once expired` : '';
  return [parts.join(' and '), late && `then ${late}`].filter(Boolean).join(', ');
}

export function Reminders({ path = '/reminders' }: { path?: string }) {
  const tab = path.startsWith('/reminders/today') ? 'today' : path.startsWith('/reminders/sent') ? 'sent' : 'rules';
  const rules = useLoad(() => api.get<Rule[]>('/reminders'));
  const emails = useLoad(() => api.get<EmailLog>('/reminders/emails'));
  const settings = useLoad(() => api.get<Settings>('/settings'));
  const [flash, setFlash] = useState<string | null>(null);
  const [sentTick, setSentTick] = useState(0); // Today is read again after Send now
  const { busy, err, run } = useAction();
  const week = Date.now() - 7 * 86_400_000;
  const notSent = (emails.data?.emails ?? []).filter((e) => e.status === 'failed' && Date.parse(e.created_at) >= week).length;

  async function sendNow() {
    const x = await run(() => api.post<{ planned: number; new: number; emailed: number; failed: number }>('/reminders/run'));
    if (x) { setFlash(x.new === 0 ? 'Nothing new to send' : !x.emailed && !x.failed ? 'Sent in the app' : `Sent: ${x.emailed} email${x.emailed === 1 ? '' : 's'}${x.failed ? `, ${x.failed} not sent` : ''}`); emails.reload(); setSentTick((t) => t + 1); }
  }
  async function saveSetting(body: Partial<Settings>) {
    const ok = await run(() => api.patch('/settings', body));
    if (ok) settings.reload();
    return !!ok;
  }

  if (!rules.data) return <Loading error={rules.error} />;
  // Each reminder has its own address, so the browser's Back button returns to the list.
  const at = path.match(/^\/reminders\/(new|\d+)$/)?.[1];
  const edit = at === 'new' ? BLANK : rules.data.find((r) => String(r.id) === at);
  if (edit) return <ChangeReminder key={at} rule={edit} onClose={() => navigate('/reminders')} onSaved={(m) => { navigate('/reminders'); setFlash(m); rules.reload(); }} />;
  const s = settings.data;

  const TABS: [typeof tab, string, string][] = [['rules', 'Reminders', '/reminders'], ['today', 'Today', '/reminders/today'], ['sent', 'Sent emails', '/reminders/sent']];
  return (
    <div className="rem">
      <div className="row between">
        <h1>Reminders</h1>
        <button className="btn primary" onClick={() => navigate('/reminders/new')}>New reminder</button>
      </div>
      {emails.data && !emails.data.configured && !emails.data.demo && (
        <div className="flash warn" data-testid="email-warning"><span><b>Email isn't set up.</b> Ask IT.</span><button className="btn small" onClick={() => navigate('/health')}>Server health</button></div>
      )}
      <Flash msg={flash} onClose={() => setFlash(null)} />
      {err && <div className="flash err">{err}</div>}
      <div className="tabs" role="tablist" aria-label="Reminders">
        {TABS.map(([t, label, to]) => (
          <button key={t} role="tab" aria-selected={tab === t} className={tab === t ? 'on' : ''} onClick={() => navigate(to)}>
            {label}{t === 'sent' && notSent > 0 && <span className="badge b-expired">{notSent} not sent</span>}
          </button>
        ))}
      </div>
      {tab !== 'sent' && s && (
        <div className="rem-daily">
          <label>Sent every day at
            <select aria-label="Send reminders at" value={s.reminderHour} disabled={busy} onChange={(e) => saveSetting({ reminderHour: Number(e.target.value) })}>
              {Array.from({ length: 24 }, (_, h) => <option key={h} value={h}>{hourLabel(h)}</option>)}
            </select></label>
          <button className="btn small" disabled={busy} onClick={sendNow}>Send now</button>
        </div>
      )}
      {tab === 'rules' && <RuleTable rules={rules.data} settings={s} busy={busy} onOpen={(r) => navigate(`/reminders/${r.id}`)}
        onSwitch={async (r, on) => { const ok = await run(() => api.put(`/reminders/${r.id}`, bodyOf({ ...r, active: on }))); if (ok) rules.reload(); return !!ok; }} onSetting={saveSetting} />}
      {tab === 'today' && <Today key={sentTick} />}
      {tab === 'sent' && <SentEmails log={emails.data} error={emails.error} onRetried={(m) => { setFlash(m); emails.reload(); }} />}
    </div>
  );
}

const bodyOf = (r: Partial<Rule>) => ({ name: r.name, scopeType: r.scope_type, scopeValue: r.scope_value || null, daysBefore: r.days_before, overdueEveryDays: r.overdue_every_days || null, recipients: r.recipients, channels: r.channels, message: r.message, active: r.active });

function RuleTable({ rules, settings, busy, onOpen, onSwitch, onSetting }: { rules: Rule[]; settings: Settings | null; busy: boolean; onOpen: (r: Rule) => void; onSwitch: (r: Rule, on: boolean) => Promise<boolean>; onSetting: (b: Partial<Settings>) => Promise<boolean> }) {
  const courses = useLoad(() => api.get<{ connected: boolean; defaults: CourseDefaults }>('/integrations/aerostudies/assignments').catch(() => null));
  const by = (ch: string[]) => list(BY.filter(([k]) => ch.includes(k)).map(([, l]) => (l === 'In the app' ? 'App' : l)));
  const cd = courses.data?.defaults;
  // A switch moves at once; the server is told straight after (and the list reloads). It moves back if that fails.
  const [over, setOver] = useState<Record<string, boolean>>({});
  const on = (k: string, v: boolean) => over[k] ?? v;
  const flipTo = async (k: string, v: boolean, f: () => Promise<boolean>) => { setOver((o) => ({ ...o, [k]: v })); if (!await f()) setOver((o) => ({ ...o, [k]: !v })); };
  return (
    <section className="card rem-card">
      <table className="list rules-table">
        <thead><tr><th>Reminder</th><th>When</th><th>To</th><th>By</th><th>On</th></tr></thead>
        <tbody>
          {rules.map((r) => (
            <tr key={r.id} className="click" onClick={() => onOpen(r)}>
              <td><button className="btn link" style={{ fontWeight: 600, color: 'var(--ink)' }} onClick={(e) => { e.stopPropagation(); onOpen(r); }}>{r.name}</button></td>
              <td className="small">{whenText(r)}</td>
              <td className="small">{list(WHO.filter(([k]) => r.recipients.includes(k)).map(([, l]) => l))}</td>
              <td className="small">{by(r.channels)}</td>
              <td onClick={(e) => e.stopPropagation()}><input type="checkbox" role="switch" className="switch" aria-label={`${r.name} on`} checked={on(`r${r.id}`, r.active)} onChange={(e) => { const v = e.target.checked; flipTo(`r${r.id}`, v, () => onSwitch(r, v)); }} /></td>
            </tr>
          ))}
          {settings && <>
            <tr><td><b>Waiting for approval</b></td><td className="small">Right away</td><td className="small">Approvers</td><td className="small">Email</td>
              <td><input type="checkbox" role="switch" className="switch" aria-label="Waiting for approval on" checked={on('q', settings.emailApproversQueue)} onChange={(e) => { const v = e.target.checked; flipTo('q', v, () => onSetting({ emailApproversQueue: v })); }} /></td></tr>
            <tr><td><b>Approved or sent back</b></td><td className="small">Right away</td><td className="small">Sender</td><td className="small">Email</td>
              <td><input type="checkbox" role="switch" className="switch" aria-label="Approved or sent back on" checked={on('s', settings.emailSendersResults)} onChange={(e) => { const v = e.target.checked; flipTo('s', v, () => onSetting({ emailSendersResults: v })); }} /></td></tr>
          </>}
          {courses.data?.connected && cd && (
            <tr className="click" onClick={() => navigate('/courses')}><td><b>Online course due</b></td>
              <td className="small">{cd.remindDays.length ? `${cd.remindDays.join(', ')} days before` : ''}{cd.lateEvery ? `, then every ${cd.lateEvery} days` : ''}</td>
              <td className="small">Pilot, and Chief pilot if late</td><td className="small">Email, App</td><td className="small"><button className="btn link small">Change</button></td></tr>
          )}
        </tbody>
      </table>
    </section>
  );
}

/** Change a reminder: a plain form, with an example of the phone notice and the email beside it. */
function ChangeReminder({ rule, onClose, onSaved }: { rule: Partial<Rule>; onClose: () => void; onSaved: (m: string) => void }) {
  const [r, setR] = useState<Partial<Rule>>(rule);
  const [msg, setMsg] = useState(toWords(rule.message ?? ''));
  const [every, setEvery] = useState(String(rule.overdue_every_days ?? 7)); // as typed: it can be empty on the way to 14
  const [tried, setTried] = useState(false);
  const tags = useLoad(() => api.get<TagInfo[]>('/tags'));
  const items = useLoad(() => api.get<TrainingItem[]>('/training'));
  const pilots = useLoad(() => api.get<PilotRow[]>('/pilots'));
  const { busy, err, run } = useAction();
  const flip = <T,>(xs: T[], v: T) => (xs.includes(v) ? xs.filter((x) => x !== v) : [...xs, v]);
  const set = (p: Partial<Rule>) => setR({ ...r, ...p });
  const isNew = r.scope_type === 'assigned';
  const setFor = (scope_type: string) => {
    set({ scope_type, scope_value: null });
    const [was, now] = scope_type === 'assigned' ? [BLANK.message, NEW_ITEM] : [NEW_ITEM, BLANK.message];
    if (msg === toWords(was)) setMsg(toWords(now)); // words someone wrote themselves are left alone
  };
  // The example: a real pilot's next item, so the words read as they will.
  const ex = useMemo(() => { const p = (pilots.data ?? []).find((x) => x.next); return p?.next ? { pilot: p.name, item: p.next.item, on: p.next.on, days: p.next.daysLeft } : { pilot: 'Taylor Fontaine', item: 'CRM certificate', on: '2027-01-01', days: 21 }; }, [pilots.data]);
  const daysWords = ex.days === 0 ? 'today' : ex.days > 0 ? `in ${ex.days} day${ex.days === 1 ? '' : 's'}` : `${-ex.days} days ago`;
  const vals: Record<string, string> = { item: ex.item, pilot: ex.pilot, date: fmt(ex.on), days: daysWords, section: '01 Aviation Document Booklet', todo: 'Send it through the My Binder app once you have it.' };
  const example = toCodes(msg).replace(/\{(\w+)\}/g, (x, k) => vals[k] ?? x);
  const missing = !r.name?.trim() ? 'name' : !r.recipients?.length ? 'to' : !r.channels?.length ? 'by' : !isNew && !r.days_before?.length && !r.overdue_every_days ? 'when' : !isNew && r.overdue_every_days && !(/^\d+$/.test(every) && +every >= 1 && +every <= 90) ? 'every' : !msg.trim() ? 'msg' : (r.scope_type === 'tag' || r.scope_type === 'item' || r.scope_type === 'rule') && !r.scope_value ? 'for' : null;
  async function save() {
    setTried(true);
    if (missing) return;
    const body = bodyOf({ ...r, overdue_every_days: r.overdue_every_days ? Number(every) : null, message: toCodes(msg) });
    if (await run(() => (r.id ? api.put(`/reminders/${r.id}`, body) : api.post('/reminders', body)))) onSaved(`${r.name} saved`);
  }
  const bad = (k: string) => (tried && missing === k ? { outline: '2px solid var(--bad)', outlineOffset: 2, borderRadius: 8 } : undefined);
  const emailSrc = `/api/reminders/example-email?${new URLSearchParams({ pilot: ex.pilot, item: ex.item, kind: isNew ? 'new' : 'due', staff: (r.recipients ?? []).includes('pilot') ? '0' : '1', ...(isNew ? {} : { on: ex.on, days: String(ex.days) }) })}`;
  return (
    <div className="rem">
      <button className="btn link rem-back" onClick={onClose}>‹ Reminders</button>
      <div className="row between">
        <h1>{rule.id ? rule.name : 'New reminder'}</h1>
        <label className="row small" style={{ gap: 8 }}>On<input type="checkbox" role="switch" className="switch" aria-label="On" checked={!!r.active} onChange={(e) => set({ active: e.target.checked })} /></label>
      </div>
      {err && <div className="flash err">{err}</div>}
      <div className="panes form-ex">
        <section className="card reminder-form">
          <label className="field"><span>Name</span><input maxLength={120} value={r.name ?? ''} onChange={(e) => set({ name: e.target.value })} style={bad('name')} /></label>
          <div className="split">
            <label className="field"><span>For</span><select value={r.scope_type} onChange={(e) => setFor(e.target.value)}>{FOR.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></label>
            {r.scope_type === 'tag' && <label className="field"><span>Tag</span><select style={bad('for')} value={r.scope_value ?? ''} onChange={(e) => set({ scope_value: e.target.value })}><option value="">Pick one</option>{tags.data && <><optgroup label="Jobs">{jobTags(tags.data).map((t) => <option key={t.id} value={t.name}>{t.name}</option>)}</optgroup><optgroup label="Other tags">{tags.data.filter((t) => !(t.kind === 'independent' && t.category === 'Job')).map((t) => <option key={t.id} value={t.name}>{t.name}</option>)}</optgroup></>}</select></label>}
            {r.scope_type === 'item' && <label className="field"><span>Item</span><select style={bad('for')} value={r.scope_value ?? ''} onChange={(e) => set({ scope_value: e.target.value })}><option value="">Pick one</option>{items.data?.map((t) => <option key={t.id} value={String(t.id)}>{t.name}</option>)}</select></label>}
            {r.scope_type === 'rule' && <label className="field"><span>Kind</span><select style={bad('for')} value={r.scope_value ?? ''} onChange={(e) => set({ scope_value: e.target.value })}><option value="">Pick one</option>{KINDS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></label>}
          </div>
          {!isNew && (
            <div style={bad('when')}><div className="form-label">Days before it expires</div>
              <div className="when-line" role="group" aria-label="Days before expiry">
                {DAYS.map((d) => { const on = r.days_before!.includes(d); return (
                  <button key={d} type="button" className={`chip ${on ? 'on' : ''}`} aria-pressed={on} onClick={() => set({ days_before: flip(r.days_before!, d) })}>{d === 0 ? 'On the day' : d}</button>); })}
              </div>
              <div className="rem-late">
                  <label className="row small" style={{ gap: 6 }}><input type="checkbox" checked={!!r.overdue_every_days} onChange={(e) => set({ overdue_every_days: e.target.checked ? 7 : null })} />Once expired, every</label>
                  <input type="number" aria-label="Days between overdue reminders" min={1} max={90} value={every} disabled={!r.overdue_every_days} onChange={(e) => setEvery(e.target.value)} style={bad('every')} /><span className="small">days{tried && missing === 'every' ? ', from 1 to 90' : ''}</span>
              </div>
            </div>
          )}
          <div role="group" aria-label="Send to"><div className="form-label">Send to</div>
            <div className="row" style={{ gap: 16, ...bad('to') }}>{WHO.map(([k, l]) => <label key={k} className="check"><input type="checkbox" checked={r.recipients!.includes(k)} onChange={() => set({ recipients: flip(r.recipients!, k) })} />{l}</label>)}</div>
          </div>
          <div role="group" aria-label="By"><div className="form-label">By</div>
            <div className="row" style={{ gap: 16, ...bad('by') }}>{BY.map(([k, l]) => <label key={k} className="check"><input type="checkbox" checked={r.channels!.includes(k)} onChange={() => set({ channels: flip(r.channels!, k) })} />{l}</label>)}</div>
          </div>
          <div className="field"><label htmlFor="rem-msg">Message</label>
            <textarea id="rem-msg" rows={3} maxLength={2000} value={msg} onChange={(e) => setMsg(e.target.value.replace(/\n/g, ' '))} style={bad('msg')} />
            <div className="chips" style={{ marginTop: 6 }} aria-label="Add a word">{WORDS.map(([, w]) => <button key={w} type="button" className="chip small" onClick={() => setMsg((m) => `${m.trimEnd()} [${w}]`)}>+ {w}</button>)}</div>
          </div>
          <div className="rem-save"><button className="btn primary" disabled={busy} onClick={save}>Save</button><button className="btn" onClick={onClose}>Cancel</button></div>
        </section>
        <aside className="rem-example" aria-label="Example">
          {(r.channels ?? []).includes('app') && <div>
            <h2>In the app</h2>
            <div className="card rem-note" data-testid="app-example"><NavIcon path="/notices" /><span>{example}</span></div>
          </div>}
          {(r.channels ?? []).includes('email') && <div>
            <h2>Email</h2>
            <iframe key={emailSrc} title="Example email" className="email-example" src={emailSrc} sandbox="" />
          </div>}
        </aside>
      </div>
    </div>
  );
}

/** Today: who gets what this morning, by name. */
function Today() {
  const p = useLoad(() => api.get<Person[]>('/reminders/people'));
  if (!p.data) return <Loading error={p.error} />;
  const state = (x: Person) => {
    if (x.email) return <span className="badge b-due30">Not sent yet</span>;
    if (x.emailStatus === 'sent') return <span className="badge b-current">Sent</span>;
    if (x.emailStatus === 'demo') return <span className="badge b-on_file">Beta outbox</span>;
    if (x.emailStatus === 'failed') return <span className="badge b-expired">Not sent</span>;
    if (x.emailStatus === 'queued') return <span className="badge b-pending">Sending</span>;
    return <span className="badge b-on_file">Nothing</span>;
  };
  return (
    <section className="card rem-card">
      {p.data.length === 0 ? <p className="muted">Nothing to send today.</p> : (
        <table className="list rem-people"><thead><tr><th>Person</th><th>Items by email</th><th>Items in the app</th><th>Email</th></tr></thead>
          <tbody>{p.data.map((x) => (
            <tr key={x.userId}><td>{x.name}<div className="tiny muted">{ROLE[x.role] ?? x.role}</div></td>
              <td className="small">{x.emailItems}</td>
              <td className="small">{x.appItems}</td><td>{state(x)}</td></tr>
          ))}</tbody>
        </table>
      )}
    </section>
  );
}

const STATUS: Record<string, [string, string]> = { sent: ['Sent', 'b-current'], demo: ['Beta outbox', 'b-on_file'], queued: ['Sending', 'b-pending'], failed: ['Not sent', 'b-expired'] };
const dayLabel = (iso: string) => new Date(iso).toLocaleDateString('en-CA', { weekday: 'long', month: 'short', day: 'numeric' });
const timeLabel = (iso: string) => new Date(iso).toLocaleTimeString('en-CA', { hour: 'numeric', minute: '2-digit' });

/** Sent emails, grouped by morning, names instead of addresses; the email itself opens beside the list. */
function SentEmails({ log, error, onRetried }: { log: EmailLog | null; error: string | null; onRetried: (m: string) => void }) {
  const [open, setOpen] = useState<number | null>(null);
  const [all, setAll] = useState<string[]>([]);
  const mail = useRef<HTMLElement>(null);
  // On a phone the email opens below the list, off the screen: go to it.
  useEffect(() => { if (open && mail.current && mail.current.getBoundingClientRect().top > innerHeight * 0.7) mail.current.scrollIntoView({ block: 'start' }); }, [open]);
  const { busy, err, run } = useAction();
  const groups = useMemo(() => {
    const m = new Map<string, EmailRow[]>();
    for (const e of log?.emails ?? []) {
      const k = `${new Date(e.created_at).toDateString()}|${e.kind}`;
      m.set(k, [...(m.get(k) ?? []), e]);
    }
    return [...m.entries()];
  }, [log]);
  if (!log) return <Loading error={error} />;
  // Trying again covers the last 7 days, like the count on the tab.
  const failed = log.emails.filter((e) => e.status === 'failed' && Date.parse(e.created_at) >= Date.now() - 7 * 86_400_000).length;
  const sel = log.emails.find((e) => e.id === open) ?? null;
  return (
    <div className="panes halves">
      <section className="card" style={{ padding: '8px 16px' }}>
        {err && <div className="flash err">{err}</div>}
        {groups.length === 0 && <p className="muted small">No emails yet.</p>}
        {groups.map(([k, rows]) => {
          const bad = rows.filter((e) => e.status === 'failed').length;
          const why = rows.find((e) => e.status === 'failed')?.error;
          const shown = all.includes(k) ? rows : rows.slice(0, 4);
          return (
            <div key={k} className="mail-group">
              <div className="row between" style={{ padding: '10px 0 6px' }}>
                <div><h2>{dayLabel(rows[0].created_at)}</h2><div className="small muted">{rows[0].kind === 'summary' ? `Daily reminders, ${timeLabel(rows[rows.length - 1].created_at)}` : 'Approvals and other notices'}</div></div>
                <span className="row" style={{ gap: 6 }}>{bad > 0 ? <><span className="badge b-expired">{bad} not sent</span>{why && <span className="tiny muted">{/not configured/i.test(why) ? "email isn't set up" : why}</span>}</> : rows.every((e) => e.status === 'demo') ? <span className="badge b-on_file">{rows.length} in the beta outbox</span> : <span className="badge b-current">{rows.length} sent</span>}</span>
              </div>
              {shown.map((e) => { const [label, cls] = STATUS[e.status] ?? [e.status, '']; return (
                <button key={e.id} className={`mail-row ${open === e.id ? 'on' : ''}`} aria-pressed={open === e.id} onClick={() => setOpen(open === e.id ? null : e.id)}>
                  <span><b>{e.name ?? e.recipient}</b><span className="small muted">{e.subject.replace(/^(PTR|Missinippi Airways Portal)( daily summary)?: /, '')}</span></span>
                  {(e.status !== 'sent' || bad > 0) && <span className={`badge ${cls}`}>{label}</span>}
                </button>); })}
              {rows.length > 4 && !all.includes(k) && <button className="btn link small" onClick={() => setAll([...all, k])}>Show {rows.length - 4} more</button>}
            </div>
          );
        })}
        {failed > 0 && (
          <div className="row" style={{ gap: 8, padding: '10px 0' }}>
            <button className="btn" disabled={busy || !log.configured} onClick={async () => { const r = await run(() => api.post<{ tried: number; sent: number }>('/reminders/emails/retry')); if (r) onRetried(`${r.sent} of ${r.tried} sent`); }}>Try the {failed} again</button>
            {!log.configured && <span className="small muted">Once email is set up</span>}
          </div>
        )}
      </section>
      {sel && (
        <aside ref={mail} className="card" style={{ padding: 14 }} aria-label="Email">
          <div className="small" style={{ marginBottom: 8 }}><b>{sel.name ?? sel.recipient}</b>, {fmtShort(sel.created_at)}, {timeLabel(sel.created_at)}{sel.status === 'failed' && <span style={{ color: 'var(--bad)' }}> (not sent)</span>}</div>
          <iframe title="The email" className="email-example" src={`/api/reminders/emails/${sel.id}/view`} sandbox="allow-popups allow-popups-to-escape-sandbox" />
        </aside>
      )}
    </div>
  );
}
