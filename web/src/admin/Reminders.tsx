import { useState } from 'react';
import { api } from '../api';
import type { TagInfo, TrainingItem } from '../types';
import { Flash, Loading, useAction, useLoad, todayIso, fmt, fmtTime } from '../ui';

interface Rule { id: number; name: string; scope_type: string; scope_value: string | null; days_before: number[]; overdue_every_days: number | null; recipients: string[]; channels: string[]; message: string; active: boolean }
interface Person { userId: number; name: string; role: string; emailItems: number; appItems: number; alreadySent: number; email: { subject: string; body: string } | null }
const ROLE: Record<string, string> = { pilot: 'Pilot', chief_pilot: 'Chief Pilot', training_captain: 'Training Captain', admin: 'Admin' };
const nItems = (n: number) => `${n} item${n === 1 ? '' : 's'}`;
interface EmailRow { id: number; recipient: string; subject: string; body: string; created_at: string; sent_at: string | null; status: string; error: string | null; attempts: number; rule: string | null }
interface EmailLog { demo: boolean; configured: boolean; emails: EmailRow[] }
const DAYS = [120, 90, 60, 45, 30, 14, 7, 0];
const WHO: [string, string][] = [['pilot', 'Pilot'], ['chief_pilot', 'Chief Pilot'], ['training_captain', 'Training Captain (same fleet)'], ['admin', 'Admin']];
const SCOPES: [string, string][] = [['all', 'All items'], ['tag', 'A tag'], ['item', 'One item'], ['rule', 'A rule type'], ['assigned', 'Newly assigned items']];
const BLANK = { name: 'New reminder', scope_type: 'all', scope_value: null, days_before: [30], overdue_every_days: null, recipients: ['pilot'], channels: ['email'], message: 'Hi {pilot}, your {item} expires on {expiry} ({days}).', active: true };

export function Reminders() {
  const rules = useLoad(() => api.get<Rule[]>('/reminders'));
  const tags = useLoad(() => api.get<TagInfo[]>('/tags'));
  const items = useLoad(() => api.get<TrainingItem[]>('/training'));
  const [sel, setSel] = useState<Partial<Rule> | null>(null);
  const [date, setDate] = useState(todayIso());
  const preview = useLoad(() => api.get<Person[]>(`/reminders/people?date=${date}`), [date]);
  const [openPerson, setOpenPerson] = useState<number | null>(null);
  const emails = useLoad(() => api.get<EmailLog>('/reminders/emails'));
  const [flash, setFlash] = useState<string | null>(null);
  const { busy, err, run } = useAction();
  async function runNow() {
    const x = await run(() => api.post<{ planned: number; new: number; emailed: number; failed: number }>('/reminders/run'));
    if (x) {
      setFlash(x.new === 0 ? 'Nothing new to send today: everyone due a reminder has already had it.'
        : `Done. ${x.emailed + x.failed ? `${x.emailed} summary email${x.emailed === 1 ? '' : 's'} ${emails.data?.demo ? 'kept in the beta outbox' : 'sent'}${x.failed ? `, ${x.failed} failed` : ''}. ` : ''}In-app reminders show on the pilots' phones now.`);
      preview.reload(); emails.reload();
    }
  }
  if (!rules.data) return <Loading error={rules.error} />;
  const r = sel;
  const flip = <T,>(list: T[], v: T) => (list.includes(v) ? list.filter((x) => x !== v) : [...list, v]);
  async function save() {
    const body = { name: r!.name, scopeType: r!.scope_type, scopeValue: r!.scope_value || null, daysBefore: r!.days_before, overdueEveryDays: r!.overdue_every_days || null, recipients: r!.recipients, channels: r!.channels, message: r!.message, active: r!.active };
    const ok = await run(() => (r!.id ? api.put(`/reminders/${r!.id}`, body) : api.post('/reminders', body)));
    if (ok) { setFlash(`Reminder "${r!.name}" saved.`); setSel(null); rules.reload(); preview.reload(); }
  }
  async function turnOff() { const ok = await run(() => api.del(`/reminders/${r!.id}`)); if (ok) { setFlash('Reminder turned off.'); setSel(null); rules.reload(); } }

  return (
    <>
      <div className="row between"><div><h1>Reminders</h1><div className="muted small">Each person gets one summary email a morning. Nobody hears about the same thing twice.</div></div><div className="row" style={{ gap: 8 }}><button className="btn" disabled={busy} onClick={runNow} title="Runs the morning job now. Nobody gets the same notice twice.">Send today's reminders now</button><button className="btn primary" onClick={() => setSel({ ...BLANK })}>New reminder</button></div></div>
      <Flash msg={flash} onClose={() => setFlash(null)} />
      {err && <div className="flash err">{err}</div>}
      <div className="panes list-detail">
        <section className="card">
          {rules.data.map((x) => (
            <button key={x.id} className="pilot-row" style={{ gridTemplateColumns: '1fr auto' }} onClick={() => setSel({ ...x })}>
              <span><b>{x.name}</b><span className="tiny muted" style={{ display: 'block' }}>{[[...x.days_before.map((d) => (d === 0 ? 'on the day' : `${d} days before`)), x.overdue_every_days ? `every ${x.overdue_every_days} days overdue` : ''].filter(Boolean).join(', '), x.recipients.map((w) => WHO.find((p) => p[0] === w)?.[1]).join(', ')].filter(Boolean).join(' · ')}</span></span>
              <span className={`badge ${x.active ? 'b-current' : 'b-on_file'}`}>{x.active ? 'On' : 'Off'}</span>
            </button>
          ))}
        </section>
        {r && (
          <section className="card col" style={{ flex: '2 1 420px' }}>
            <label className="field"><span>Name</span><input value={r.name} onChange={(e) => setSel({ ...r, name: e.target.value })} /></label>
            <div className="split">
              <label className="field"><span>Applies to</span><select value={r.scope_type} onChange={(e) => setSel({ ...r, scope_type: e.target.value, scope_value: null })}>{SCOPES.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></label>
              {r.scope_type === 'tag' && <label className="field"><span>Tag</span><select value={r.scope_value ?? ''} onChange={(e) => setSel({ ...r, scope_value: e.target.value })}><option value="">Pick one</option>{tags.data?.map((t) => <option key={t.id} value={t.name}>{t.name}</option>)}</select></label>}
              {r.scope_type === 'item' && <label className="field"><span>Item</span><select value={r.scope_value ?? ''} onChange={(e) => setSel({ ...r, scope_value: e.target.value })}><option value="">Pick one</option>{items.data?.map((t) => <option key={t.id} value={String(t.id)}>{t.name}</option>)}</select></label>}
              {r.scope_type === 'rule' && <label className="field"><span>Rule</span><select value={r.scope_value ?? ''} onChange={(e) => setSel({ ...r, scope_value: e.target.value })}><option value="">Pick one</option>{['recurrent', 'medical', 'document', 'initial', 'evidence', 'confirm'].map((x) => <option key={x}>{x}</option>)}</select></label>}
            </div>
            {r.scope_type !== 'assigned' && <>
              <span className="small" style={{ fontWeight: 600 }}>When</span>
              <div className="chips">{DAYS.map((d) => <button key={d} type="button" className={`chip ${r.days_before!.includes(d) ? 'on' : ''}`} aria-pressed={r.days_before!.includes(d)} onClick={() => setSel({ ...r, days_before: flip(r.days_before!, d) })}>{d === 0 ? 'Expiry day' : `${d} days before`}</button>)}</div>
              <label className="check small"><input type="checkbox" checked={!!r.overdue_every_days} onChange={(e) => setSel({ ...r, overdue_every_days: e.target.checked ? 7 : null })} /> Keep reminding every
                <input type="number" min={1} max={90} value={r.overdue_every_days ?? 7} disabled={!r.overdue_every_days} onChange={(e) => setSel({ ...r, overdue_every_days: Number(e.target.value) })} style={{ width: 60 }} /> days once overdue</label>
            </>}
            <span className="small" style={{ fontWeight: 600 }}>Who</span>
            <div className="chips">{WHO.map(([k, l]) => <button key={k} type="button" className={`chip ${r.recipients!.includes(k) ? 'on' : ''}`} aria-pressed={r.recipients!.includes(k)} onClick={() => setSel({ ...r, recipients: flip(r.recipients!, k) })}>{l}</button>)}</div>
            <span className="small" style={{ fontWeight: 600 }}>How</span>
            <div className="chips">{[['email', 'Email'], ['app', 'In the app']].map(([k, l]) => <button key={k} type="button" className={`chip ${r.channels!.includes(k) ? 'on' : ''}`} aria-pressed={r.channels!.includes(k)} onClick={() => setSel({ ...r, channels: flip(r.channels!, k) })}>{l}</button>)}</div>
            <label className="field"><span>Message in the app <span className="hint">{'{pilot} {item} {section} {expiry} {days} {todo}'}</span></span><textarea value={r.message} onChange={(e) => setSel({ ...r, message: e.target.value })} /></label>
            <label className="check small"><input type="checkbox" checked={!!r.active} onChange={(e) => setSel({ ...r, active: e.target.checked })} /> On</label>
            <div className="row"><button className="btn primary" disabled={busy} onClick={save}>Save</button>{r.id && r.active && <button className="btn danger" disabled={busy} onClick={turnOff}>Turn off</button>}<button className="btn" onClick={() => setSel(null)}>Close</button></div>
          </section>
        )}
      </div>
      <section className="card">
        <div className="row between"><h2>Who hears what</h2><label className="field"><span className="small">On</span><input type="date" value={date} onChange={(e) => { setDate(e.target.value); setOpenPerson(null); }} /></label></div>
        {!preview.data ? <Loading error={preview.error} /> : preview.data.length === 0 ? <p className="muted small">Nothing on {fmt(date)}.</p> : (
          <table className="list"><thead><tr><th>Person</th><th>Email</th><th>In the app</th></tr></thead>
            <tbody>{preview.data.map((p) => [
              <tr key={p.userId} className={p.email ? 'click' : ''} onClick={() => p.email && setOpenPerson(openPerson === p.userId ? null : p.userId)} aria-expanded={p.email ? openPerson === p.userId : undefined}>
                <td>{p.name}<div className="tiny muted">{ROLE[p.role] ?? p.role}</div></td>
                <td className="small">{p.email ? `1 summary, ${nItems(p.emailItems)}` : p.alreadySent ? 'Already sent' : '-'}</td>
                <td className="small">{p.appItems ? nItems(p.appItems) : '-'}</td>
              </tr>,
              openPerson === p.userId && p.email && <tr key={`${p.userId}-mail`}><td colSpan={3}><div className="small" style={{ fontWeight: 600 }}>{p.email.subject}</div><pre className="small" style={{ whiteSpace: 'pre-wrap', margin: '6px 0 0', fontFamily: 'inherit' }}>{p.email.body}</pre></td></tr>,
            ])}</tbody>
          </table>
        )}
      </section>
      <EmailLogCard log={emails.data} error={emails.error} />
    </>
  );
}

const EMAIL_STATUS: Record<string, [string, string]> = {
  sent: ['Sent', 'b-current'], demo: ['Beta outbox (not delivered)', 'b-on_file'], queued: ['Sending', 'b-pending'], failed: ['Failed', 'b-expired'],
};
function EmailLogCard({ log, error }: { log: EmailLog | null; error: string | null }) {
  const [open, setOpen] = useState<number | null>(null);
  return (
    <section className="card">
      <h2>Email log</h2>
      {!log ? <Loading error={error} /> : <>
        <p className="small muted" style={{ marginTop: 0 }}>
          {log.demo ? 'This is the beta: it sends no real email, so each email is kept here instead. Open one to read exactly what would be sent.'
            : log.configured ? 'Every reminder email and what happened to it. Failed emails are tried again every hour, up to 4 times.'
            : 'Email is not set up on this server (PB_MAIL_FROM_GRAPH or PB_SMTP_HOST), so reminder emails fail and only in-app reminders reach people.'}
        </p>
        {log.emails.length === 0 ? <p className="muted small">No emails yet.</p> : (
          <table className="list"><thead><tr><th>When</th><th>To</th><th>Subject</th><th>Status</th></tr></thead>
            <tbody>{log.emails.map((e) => {
              const [label, cls] = EMAIL_STATUS[e.status] ?? [e.status, ''];
              return [
                <tr key={e.id} className="click" onClick={() => setOpen(open === e.id ? null : e.id)} aria-expanded={open === e.id}>
                  <td className="small" style={{ whiteSpace: 'nowrap' }}>{fmtTime(e.sent_at ?? e.created_at)}</td><td className="small">{e.recipient}</td>
                  <td className="small">{e.subject}{e.rule && <div className="tiny muted">{e.rule}</div>}</td>
                  <td><span className={`badge ${cls}`}>{label}</span>{e.error && <div className="tiny muted">{e.error}{e.attempts > 1 ? ` (${e.attempts} tries)` : ''}</div>}</td>
                </tr>,
                open === e.id && <tr key={`${e.id}-body`}><td colSpan={4}><pre className="small" style={{ whiteSpace: 'pre-wrap', margin: 0, fontFamily: 'inherit' }}>{e.body}</pre>
                  <a className="btn small" style={{ marginTop: 8 }} href={`/api/reminders/emails/${e.id}/view`} target="_blank" rel="noopener">See it as the email</a></td></tr>,
              ];
            })}</tbody>
          </table>
        )}
      </>}
    </section>
  );
}
