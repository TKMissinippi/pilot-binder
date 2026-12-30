// The crew schedule's dialogs: a flight to book, a day, a person, crew travel, who sees it, importing and settings.
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { api } from '../api';
import { Loading, Modal, useAction, useLoad } from '../ui';
import { addDays, clock, codeGroups, codeStyle, CodeChips, dayText, googleFlights, hours, monthName, RULE, shortDay, Tags } from './rotationShared';
import type { Code, Data, Kind, Leg, Person, Reminders, RestRule, RuleSet, Settings, Task } from './rotationShared';
import type { TagInfo } from '../types';

/** A place to drop a file or press to pick one. */
function FileDrop({ label, types, accept, busy, onFile, testid }: { label: string; types: string; accept: string; busy: boolean; onFile: (f: File) => void; testid: string }) {
  const [over, setOver] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  return (
    <label className={`cs-drop${over ? ' over' : ''}${busy ? ' busy' : ''}`} onDragOver={(e) => { e.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)}
      onDrop={(e) => { e.preventDefault(); setOver(false); const f = e.dataTransfer.files[0]; if (f && !busy) onFile(f); }}>
      <svg viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 16V4.5M7.5 9 12 4.5 16.5 9M4.5 15.5v4h15v-4" /></svg>
      <b>{busy ? 'Reading…' : label}</b><span className="small muted">{types}</span>
      <input ref={input} type="file" accept={accept} disabled={busy} aria-label={label} data-testid={testid} onChange={(e) => { const f = e.target.files?.[0]; if (f) onFile(f); e.target.value = ''; }} />
    </label>
  );
}

/** The buttons at the foot of a dialog: what it does on the right, anything that takes away on the left. */
const Foot = ({ children, danger }: { children: ReactNode; danger?: ReactNode }) => <div className="cs-dialog-foot">{danger}<span className="grow" />{children}</div>;

export function BookingForm({ data, task, onClose, onSaved, onDay }: { data: Data; task: Task; onClose: () => void; onSaved: (m: string) => void; onDay: () => void }) {
  const { r, kind, c } = task;
  const s = data.settings;
  const existing = c.booking;
  const [home, setHomeOnly] = useState(r.homeAirport ?? '');
  const from = kind === 'in' ? home : s.airport;
  const to = kind === 'in' ? s.airport : home;
  const day = c.needBy;
  const tags = data.people.find((p) => p.id === r.personId)?.tags ?? [];
  const blank = (): Leg => ({ flight: '', from, to, date: day, departs: null, arrives: null });
  const [status, setStatus] = useState<'booked' | 'not_needed'>(existing?.status ?? 'booked');
  const [legs, setLegs] = useState<Leg[]>(existing?.legs.length ? existing.legs : [blank()]);
  const [confirmation, setConfirmation] = useState(existing?.confirmation ?? '');
  const [note, setNote] = useState(existing?.note ?? '');
  const [found, setFound] = useState<{ options: Option[]; cached: boolean } | null>(null);
  const { busy, err, run } = useAction();
  /** One flight changed; where it lands is where the next one leaves from, until that is typed over. */
  const setLeg = (i: number, p: Partial<Leg>) => setLegs(legs.map((l, j) => (j === i ? { ...l, ...p } : j === i + 1 && p.to !== undefined && l.from === legs[i].to ? { ...l, from: p.to } : l)));
  /** Another flight on the way: the stop between them is left to fill in. */
  const addLeg = () => { const last = legs[legs.length - 1]; const stop = last.to && last.to !== to ? last.to : ''; setLegs([...legs.slice(0, -1), { ...last, to: stop }, { ...blank(), from: stop, date: last.date }]); };
  const valid = /^[A-Z]{3}$/.test(home);
  /** The home airport, and with it the end of the trip that was left blank or still says the old one. */
  function setHome(v: string) {
    const end = kind === 'in' ? 0 : legs.length - 1; const side = kind === 'in' ? 'from' : 'to';
    setLegs(legs.map((l, i) => (i === end && (!l[side] || l[side] === home) ? { ...l, [side]: v } : l)));
    setHomeOnly(v);
  }
  // Something to go by: a flight number, a time or a booking reference. Without one, Save would mark an empty form booked.
  const filled = status === 'not_needed' || !!confirmation.trim() || legs.some((l) => l.flight.trim() || l.departs || l.arrives);

  async function saveHome() {
    if (home === (r.homeAirport ?? '')) return true;
    return !!(await run(() => api.patch(`/rotations/people/${r.personId}`, { homeAirport: home })));
  }
  async function suggest() {
    if (!(await saveHome())) return;
    const x = await run(() => api.get<{ options: Option[]; cached: boolean }>(`/rotations/suggest?personId=${r.personId}&kind=${kind}&day=${kind === 'in' ? r.start : r.end}&from=${home}`));
    if (x) setFound(x);
  }
  /** Fills a flight in from its number and day (one flight search): the times, and the connecting flight with it. */
  async function fill(i: number) {
    // An airport left blank is the person's own (typed above after the flight was added).
    const l = { ...legs[i], from: legs[i].from || home, to: legs[i].to || home };
    if (!(await saveHome())) return;
    const x = await run(() => api.get<{ legs: Option['legs'] }>(`/rotations/flight?flight=${encodeURIComponent(l.flight)}&date=${l.date}&from=${l.from}&to=${l.to}`));
    if (x) setLegs([...legs.slice(0, i), ...x.legs.map((f) => ({ flight: f.flight, from: f.from, to: f.to, date: f.date, departs: f.departs, arrives: f.arrives })), ...legs.slice(i + 1)]);
  }
  async function save() {
    if (!(await saveHome())) return;
    const body = { personId: r.personId, kind, day: kind === 'in' ? r.start : r.end, status, legs: status === 'booked' ? legs.map((l) => ({ ...l, departs: l.departs || null, arrives: l.arrives || null })) : [], confirmation, note };
    if (await run(() => api.put('/rotations/bookings', body))) onSaved(`Saved: ${r.name}, flight ${kind === 'in' ? 'in' : 'home'}.`);
  }
  async function remove() {
    if (existing && await run(() => api.del(`/rotations/bookings/${existing.id}`))) onSaved(`Removed: ${r.name}, flight ${kind === 'in' ? 'in' : 'home'}.`);
  }
  return (
    <Modal title={`Flight ${kind === 'in' ? 'in' : 'home'}: ${r.name}`} onClose={onClose} wide>
      <div className="col">
        <dl className="cs-facts">
          <div><dt>{kind === 'in' ? `Land in ${s.airport} by` : 'Leave'}</dt><dd>{kind === 'in' ? `${clock(s.arriveBy)}, ${dayText(day)}` : `${dayText(day)} or later`}</dd></div>
          <div><dt>Rotation</dt><dd><CodeChips codes={r.codes} all={s.codes} /> {r.start === r.end ? shortDay(r.start) : `${shortDay(r.start)} to ${shortDay(r.end)}`}</dd></div>
          {tags.length > 0 && <div data-testid="rot-booking-tags"><dt>Preferences</dt><dd><Tags tags={tags} /></dd></div>}
        </dl>
        {c.state === 'late' && <div className="flash warn">{c.says}</div>}
        {err && <div className="flash err">{err}</div>}
        <div className="row cs-find">
          <label className="field"><span>{kind === 'in' ? 'From' : 'Home to'}</span>
            <input value={home} maxLength={3} placeholder="YYZ" onChange={(e) => setHome(e.target.value.toUpperCase())} aria-invalid={!!home && !valid} data-testid="rot-home" /></label>
          {data.searchReady && <button className="btn" disabled={busy || !valid} onClick={suggest} data-testid="rot-suggest">Suggest flights</button>}
          <a className={`btn${valid ? '' : ' disabled'}`} href={valid ? googleFlights(from, to, day) : undefined} target="_blank" rel="noreferrer" aria-disabled={!valid}>Google Flights ↗</a>
        </div>
        {found && <Suggestions options={found.options} kind={kind} onUse={(o) => { setStatus('booked'); setLegs(o.legs.map((l) => ({ flight: l.flight, from: l.from, to: l.to, date: l.date, departs: l.departs, arrives: l.arrives }))); setFound(null); }} />}
        <div className="seg cs-seg" role="group" aria-label="Booking">
          <button aria-pressed={status === 'booked'} onClick={() => setStatus('booked')}>Booked</button>
          <button aria-pressed={status === 'not_needed'} onClick={() => setStatus('not_needed')}>No flight needed</button>
        </div>
        {status === 'booked' && (
          <div className="col" style={{ gap: 8 }}>
            {legs.map((l, i) => (
              <div key={i} className="rot-leg">
                <label className="field"><span>Flight</span><input value={l.flight} placeholder="AC 8571" onChange={(e) => setLeg(i, { flight: e.target.value.toUpperCase() })} data-testid="rot-leg-flight" /></label>
                <label className="field"><span>From</span><input value={l.from} maxLength={3} onChange={(e) => setLeg(i, { from: e.target.value.toUpperCase() })} /></label>
                <label className="field"><span>To</span><input value={l.to} maxLength={3} onChange={(e) => setLeg(i, { to: e.target.value.toUpperCase() })} /></label>
                <label className="field"><span>Date</span><input type="date" value={l.date} onChange={(e) => setLeg(i, { date: e.target.value })} /></label>
                <label className="field"><span>Leaves</span><input type="time" value={l.departs ?? ''} onChange={(e) => setLeg(i, { departs: e.target.value || null })} /></label>
                <label className="field"><span>Lands</span><input type="time" value={l.arrives ?? ''} onChange={(e) => setLeg(i, { arrives: e.target.value || null })} /></label>
                {data.searchReady && <button className="btn small" disabled={busy || l.flight.trim().length < 3 || !/^[A-Z]{3}$/.test(l.from || home) || !/^[A-Z]{3}$/.test(l.to || home) || !l.date} title="Fill in the times from the flight number and day" onClick={() => fill(i)} data-testid="rot-leg-fill">Fill in</button>}
                {legs.length > 1 && <button className="btn small" aria-label="Remove this flight" onClick={() => setLegs(legs.filter((_, j) => j !== i))}>✕</button>}
              </div>
            ))}
            {legs.length < 4 && <div><button className="btn small" onClick={addLeg}>Add connecting flight</button></div>}
            <label className="field" style={{ maxWidth: 260 }}><span>Booking reference</span><input value={confirmation} onChange={(e) => setConfirmation(e.target.value.toUpperCase())} /></label>
          </div>
        )}
        <label className="field"><span>{status === 'not_needed' ? 'Reason' : 'Note'}</span><input value={note} onChange={(e) => setNote(e.target.value)} placeholder={status === 'not_needed' ? 'Driving, already in Winnipeg' : ''} /></label>
        <Foot danger={existing && <button className="btn danger" disabled={busy} onClick={remove}>Remove booking</button>}>
          {day >= data.first && day <= data.last && <button className="btn" onClick={onDay} data-testid="rot-edit-day">Change this day</button>}
          <button className="btn primary" disabled={busy || !filled || (!!home && !valid)} onClick={save} data-testid="rot-save">Save</button>
        </Foot>
        {existing?.updatedBy && <span className="tiny muted">{existing.updatedBy}, {new Date(existing.updatedAt).toLocaleString('en-CA', { dateStyle: 'medium', timeStyle: 'short' })}</span>}
      </div>
    </Modal>
  );
}

interface Option { legs: { airline: string; flight: string; from: string; to: string; date: string; departs: string; arrives: string; arrivesDate: string }[]; minutes: number | null; price: number | null; stops: number }

function Suggestions({ options, kind, onUse }: { options: Option[]; kind: 'in' | 'home'; onUse: (o: Option) => void }) {
  if (!options.length) return <div className="flash warn" style={{ padding: '8px 12px' }}>No flights found{kind === 'in' ? ' that land in time' : ''}.</div>;
  return (
    <div className="rot-sugg" data-testid="rot-suggestions">
      {options.map((o, i) => (
        <div key={i} className="rot-opt">
          <span className="grow">
            <b>{clock(o.legs[0].departs)} → {clock(o.legs.at(-1)!.arrives)}</b> <span className="small muted">{o.stops ? `${o.stops} stop${o.stops > 1 ? 's' : ''} (${o.legs.slice(0, -1).map((l) => l.to).join(', ')})` : 'Nonstop'} · {hours(o.minutes)}</span>
            <span className="small muted" style={{ display: 'block' }}>{[...new Set(o.legs.map((l) => l.airline))].join(', ')} · {o.legs.map((l) => l.flight).join(' + ')}</span>
          </span>
          {o.price != null && <b className="small">${o.price}</b>}
          <button className="btn small" onClick={() => onUse(o)}>Use</button>
        </div>
      ))}
      <span className="tiny muted">Prices from Google Flights.</span>
    </div>
  );
}

interface Preview { token: string; month: string; title: string | null; groups: string[]; people: { name: string; group: string | null; days: number; pilotId: number | null; how: 'linked' | 'same' | 'guess' | 'none'; booksFlights: boolean; homeAirport: string | null; sameAs: string | null; isNew: boolean }[]; newCodes: string[]; warnings: string[]; replaces: { importedAt: string; file: string; draft?: number } | null; pilots: { id: number; name: string }[] }

export function ImportForm({ onClose, onDone }: { onClose: () => void; onDone: (msg: string, month: string) => void }) {
  const [p, setP] = useState<Preview | null>(null);
  const [links, setLinks] = useState<Record<string, number | null>>({});
  const { busy, err, run } = useAction();
  async function upload(f: File) {
    const fd = new FormData(); fd.append('file', f);
    const r = await run(() => api.upload<Preview>('/rotations/import/preview', fd));
    if (r) { setP(r); setLinks(Object.fromEntries(r.people.map((x) => [x.name, x.pilotId]))); }
  }
  async function apply() {
    const r = await run(() => api.post<{ month: string; people: number }>('/rotations/import/apply', { token: p!.token, links }));
    if (r) onDone(`Imported ${monthName(r.month)}: ${r.people} ${r.people === 1 ? 'person' : 'people'}.`, r.month);
  }
  return (
    <Modal title="Import schedule" onClose={onClose} wide>
      <div className="col">
        {err && <div className="flash err">{err}</div>}
        {!p ? (
          <>
            <FileDrop label="Choose or drop the schedule" types="Excel (.xlsx), one row per pilot, one column per day" accept=".xlsx" busy={busy} onFile={upload} testid="rot-file" />
            <span className="small muted">Importing a month again replaces its days. Booked flights are kept.</span>
          </>
        ) : (
          <>
            <div><b>{p.title ?? monthName(p.month)}</b> <span className="small muted">· {p.people.length === 1 ? '1 person' : `${p.people.length} people`}{p.replaces ? ` · replaces the one imported ${new Date(p.replaces.importedAt).toLocaleDateString('en-CA', { month: 'short', day: 'numeric' })}${p.replaces.draft ? ' and drops its draft' : ''}` : ''}</span></div>
            {p.warnings.length > 0 && <div className="flash warn"><ul style={{ margin: 0 }}>{p.warnings.map((w) => <li key={w}>{w}</li>)}</ul></div>}
            {p.newCodes.length > 0 && <div className="flash warn">New codes: {p.newCodes.join(', ')}. Set what they mean in Settings, Codes.</div>}
            <div className="cs-scroll"><table className="list cs-import">
              <thead><tr><th>On the schedule</th><th>Binder</th><th>Flights</th><th>Days</th></tr></thead>
              <tbody>
                {[...(p.people.some((x) => !x.group || !p.groups.includes(x.group)) ? [null] : []), ...p.groups].map((g) => [
                  <tr key={g ?? '-'} className="section-row"><td colSpan={4}>{g ?? 'Not in a group'}</td></tr>,
                  ...p.people.filter((x) => (g ? x.group === g : !x.group || !p.groups.includes(x.group))).map((x) => (
                    <tr key={x.name}>
                      <td>{x.name}</td>
                      <td><select className={x.how === 'guess' && links[x.name] === x.pilotId ? 'suggested guess' : ''} value={links[x.name] ?? ''} onChange={(e) => setLinks({ ...links, [x.name]: e.target.value ? Number(e.target.value) : null })} aria-label={`Person in PTR for ${x.name}`}>
                        <option value="">None</option>
                        {p.pilots.map((pl) => <option key={pl.id} value={pl.id}>{pl.name}</option>)}
                      </select>{x.how === 'guess' && links[x.name] === x.pilotId && <span className="tiny muted"> Check this match</span>}</td>
                      <td className="small">{x.isNew ? <span className="muted">New</span> : <>{x.booksFlights ? 'Booked by us' : <span className="muted">Not booked</span>}{x.homeAirport && <> <span className="rot-base">{x.homeAirport}</span></>}{x.sameAs && <span className="tiny muted"> was “{x.sameAs}”</span>}</>}</td>
                      <td className="small muted">{x.days || '—'}</td>
                    </tr>
                  )),
                ])}
              </tbody>
            </table></div>
            <Foot><button className="btn" onClick={() => setP(null)}>Choose another file</button><button className="btn primary" disabled={busy} onClick={apply} data-testid="rot-apply">Import {monthName(p.month)}</button></Foot>
          </>
        )}
      </div>
    </Modal>
  );
}

export function SettingsForm({ data, onClose, onSaved }: { data: Data; onClose: () => void; onSaved: (m: string) => void }) {
  // Each code remembers the name it had, so a new name reaches the days already on the schedule.
  const [s, setS] = useState<Omit<Settings, 'codes'> & { codes: (Code & { was?: string })[] }>(() => ({ ...data.settings, codes: data.settings.codes.map((c) => ({ ...c, was: c.code })) }));
  const [key, setKey] = useState('');
  const [part, setPart] = useState<'travel' | 'reminders' | 'rest' | 'codes'>('travel');
  const { busy, err, run } = useAction();
  const setCode = (i: number, p: Partial<Code>) => setS({ ...s, codes: s.codes.map((c, j) => (j === i ? { ...c, ...p } : c)) });
  const setRest = (r: RuleSet, p: Partial<RestRule>) => setS({ ...s, rest: { ...s.rest, [r]: { ...s.rest[r], ...p } } });
  const pick = (from: number, to: number, now: number) => [...new Set([...Array.from({ length: to - from + 1 }, (_, i) => from + i), now])].sort((a, b) => a - b);
  async function save() {
    if (key && !(await run(() => api.put('/rotations/search-key', { key })))) return;
    const renames = s.codes.filter((c) => c.was && c.code.trim() && c.was !== c.code.trim()).map((c) => ({ from: c.was!, to: c.code.trim() }));
    if (await run(() => api.put('/rotations/settings', { ...s, codes: s.codes.map(({ was: _, ...c }) => c), renames }))) onSaved('Settings saved.');
  }
  return (
    <Modal title="Schedule settings" onClose={onClose} wide>
      <div className="col cs-settings">
        <div className="tabs" role="group" aria-label="Settings">
          {([['travel', 'Travel'], ['reminders', 'Reminders'], ['rest', 'Days off'], ['codes', 'Codes']] as const).map(([k, label]) => <button key={k} className={part === k ? 'on' : ''} aria-pressed={part === k} onClick={() => setPart(k)} data-testid={`rot-set-${k}`}>{label}</button>)}
        </div>
        {err && <div className="flash err">{err}</div>}
        {part === 'travel' && (
          <div className="cs-set">
            <label><span>Fly crew to</span><input value={s.airport} maxLength={3} onChange={(e) => setS({ ...s, airport: e.target.value.toUpperCase() })} style={{ width: 90 }} /></label>
            <label><span>Land by, the day before</span><input type="time" value={s.arriveBy} onChange={(e) => setS({ ...s, arriveBy: e.target.value })} /></label>
            <label><span>Show on the dashboard</span><select value={s.lookAheadDays} onChange={(e) => setS({ ...s, lookAheadDays: Number(e.target.value) })}>{pick(7, 7, s.lookAheadDays).concat(14, 21, 30).filter((n, i, a) => a.indexOf(n) === i).sort((a, b) => a - b).map((n) => <option key={n} value={n}>{n} days ahead</option>)}</select></label>
            <div><span>Flight search key<small>SerpApi, for suggested flights and times. {data.searchReady ? 'Saved.' : 'Not set.'}</small></span>
              <span className="row"><input type="password" autoComplete="off" aria-label="SerpApi key" value={key} placeholder={data.searchReady ? '••••••••' : 'Paste the key'} onChange={(e) => setKey(e.target.value.trim())} />
                {data.searchReady && <button className="btn small danger" disabled={busy} onClick={async () => { if (await run(() => api.put('/rotations/search-key', { key: null }))) onSaved('Flight search turned off.'); }}>Remove</button>}</span></div>
          </div>
        )}
        {part === 'reminders' && <Reminding data={data} value={s.reminders} onChange={(reminders) => setS({ ...s, reminders })} />}
        {part === 'rest' && (['medevac', 'sked'] as RuleSet[]).map((r) => (
          <section key={r} className="cs-set" data-testid={`rot-rest-${r}`}>
            <h3>{RULE[r].name}</h3>
            <label><span>Days off in a row<small>Also kept free before and after each rotation</small></span><select value={s.rest[r].days} onChange={(e) => setRest(r, { days: Number(e.target.value) })} aria-label={`${RULE[r].name}: protected days off`}>{pick(1, 7, s.rest[r].days).map((n) => <option key={n} value={n}>{n} days</option>)}</select></label>
            <label><span>In every<small>{r === 'medevac' ? 'CARs 700.119(1)(b): 3 days in every 17' : 'CARs 700.29(1)(d): 120 hours with 5 nights in every 21 days'}</small></span><select value={s.rest[r].window} onChange={(e) => setRest(r, { window: Number(e.target.value) })} aria-label={`${RULE[r].name}: due in every`}>{pick(10, 30, s.rest[r].window).map((n) => <option key={n} value={n}>{n} days</option>)}</select></label>
          </section>
        ))}
        {part === 'codes' && (
          <div className="cs-codes-edit">
            <div className="cs-code-row head" aria-hidden="true"><span>Colour</span><span>Code</span><span>Meaning</span><span>Counts as</span><span /></div>
            {s.codes.map((c, i) => (
              <div key={i} className="cs-code-row">
                <input type="color" value={c.color ?? '#ffffff'} onChange={(e) => setCode(i, { color: e.target.value })} aria-label={`Colour of ${c.code}`} />
                <input value={c.code} onChange={(e) => setCode(i, { code: e.target.value })} aria-label="Code" />
                <input value={c.label} onChange={(e) => setCode(i, { label: e.target.value })} aria-label={`What ${c.code} means`} />
                <select value={c.kind === 'duty' ? c.rules ?? 'medevac' : c.kind} aria-label={`What ${c.code} counts as`}
                  onChange={(e) => { const v = e.target.value; setCode(i, v === 'medevac' || v === 'sked' ? { kind: 'duty', rules: v } : { kind: v as Kind, rules: null }); }}>
                  <option value="medevac">Medevac rotation</option><option value="sked">Sked rotation</option><option value="extends">Standby or training</option><option value="off">Day off</option><option value="other">Other work</option>
                </select>
                <button className="icon-btn" aria-label={`Remove ${c.code}`} onClick={() => setS({ ...s, codes: s.codes.filter((_, j) => j !== i) })}>✕</button>
              </div>
            ))}
            <div><button className="btn small" onClick={() => setS({ ...s, codes: [...s.codes, { code: '', label: '', kind: 'other', color: null, rules: null }] })}>Add code</button></div>
          </div>
        )}
        <Foot><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={busy} onClick={save}>Save</button></Foot>
      </div>
    </Modal>
  );
}

const REMIND_DAYS = [30, 21, 14, 10, 7, 5, 3, 2, 1, 0];
/** Rotation settings: who is reminded of flights not booked yet, and how many days before they are needed. */
function Reminding({ data, value, onChange }: { data: Data; value: Reminders; onChange: (r: Reminders) => void }) {
  const chosen = value.people ?? [];
  const toggleDay = (n: number) => onChange({ ...value, days: value.days.includes(n) ? value.days.filter((d) => d !== n) : [...value.days, n].sort((a, b) => b - a) });
  const [sent, setSent] = useState<string | null>(null);
  const { busy, err, run } = useAction();
  async function sendNow() {
    const r = await run(() => api.post<{ flights: number; notices: number; emails: number }>('/rotations/reminders/run', {}));
    if (r) setSent(!r.flights ? 'No flights need a reminder today.' : !r.notices ? `${r.flights} flight${r.flights === 1 ? '' : 's'} not booked, already reminded today.` : `Sent: ${r.notices} reminder${r.notices === 1 ? '' : 's'} in the app and ${r.emails} email${r.emails === 1 ? '' : 's'}.`);
  }
  const togglePerson = (id: number) => onChange({ ...value, people: chosen.includes(id) ? chosen.filter((x) => x !== id) : [...chosen, id] });
  return (
    <div className="col rot-remind" data-testid="rot-reminders">
      <label className="cs-switch"><span><b>Flight reminders</b><small>Email and in the app, until the flight is booked</small></span><input type="checkbox" className="switch" data-testid="rot-remind-on" checked={value.on} onChange={(e) => onChange({ ...value, on: e.target.checked })} /></label>
      {value.on && <>
        <fieldset className="cs-fieldset"><legend>Days before</legend>
          <div className="chips">{REMIND_DAYS.map((n) => <label key={n} className={`chip cs-tick ${value.days.includes(n) ? 'on' : ''}`}><input type="checkbox" checked={value.days.includes(n)} onChange={() => toggleDay(n)} />{n === 0 ? 'Same day' : `${n} day${n === 1 ? '' : 's'}`}</label>)}</div>
        </fieldset>
        <fieldset className="cs-fieldset"><legend>Send to</legend>
          <div className="seg cs-seg" role="group" aria-label="Who is reminded">
            <button aria-pressed={value.people === null} data-testid="rot-remind-admins" onClick={() => onChange({ ...value, people: null })}>All admins</button>
            <button aria-pressed={value.people !== null} data-testid="rot-remind-pick" onClick={() => onChange({ ...value, people: value.people ?? data.reminded.map((u) => u.id) })}>Chosen people</button>
          </div>
          {value.people === null
            ? <span className="small muted">{data.reminded.map((u) => u.name).join(', ') || 'No admin has an account'}</span>
            : <div className="rot-remind-people">
                {data.staff.map((u) => <label key={u.id} className="check"><input type="checkbox" checked={chosen.includes(u.id)} onChange={() => togglePerson(u.id)} aria-label={`Remind ${u.name}`} /><span>{u.name}<small className="muted">{u.email}</small></span></label>)}
                {!chosen.length && <span className="small cs-bad">Nobody chosen</span>}
              </div>}
        </fieldset>
        <div className="row" style={{ alignItems: 'center' }}>
          <button className="btn small" disabled={busy} data-testid="rot-remind-now" onClick={sendNow}>Send today's now</button>
          <span className="small muted">{err ?? sent ?? 'Sent every morning'}</span>
        </div>
      </>}
    </div>
  );
}

export function PersonForm({ data, person, onClose, onSaved }: { data: Data; person: Person; onClose: () => void; onSaved: (m: string) => void }) {
  const [home, setHome] = useState(person.homeAirport ?? '');
  const [books, setBooks] = useState(person.booksFlights);
  const [pilotId, setPilotId] = useState<number | null>(person.pilotId);
  const [tags, setTags] = useState<string[]>(person.tags);
  const [tag, setTag] = useState('');
  const { busy, err, run } = useAction();
  const rots = data.rotations.filter((r) => r.personId === person.id);
  const daysHere = data.days.filter((x) => x.personId === person.id).length;
  const [sure, setSure] = useState(false);
  const remove = async () => { if (await run(() => api.del(`/rotations/months/${data.month}/people/${person.id}`))) onSaved(`${person.name} removed from ${monthName(data.month)}.`); };
  // Tags already used on someone, to pick from instead of typing them again.
  const used = [...new Set(data.people.flatMap((p) => p.tags))].filter((t) => !tags.some((x) => x.toLowerCase() === t.toLowerCase())).sort();
  const add = (t: string) => { const v = t.trim().slice(0, 40); if (v && !tags.some((x) => x.toLowerCase() === v.toLowerCase())) setTags([...tags, v]); setTag(''); };
  return (
    <Modal title={person.name} onClose={onClose}>
      <div className="col">
        {err && <div className="flash err">{err}</div>}
        {rots.length > 0 && <div className="cs-rots">{rots.map((r) => <div key={r.start}><CodeChips codes={r.codes} all={data.settings.codes} />{dayText(r.start)} – {dayText(r.end)}</div>)}</div>}
        <label className="cs-switch"><span><b>Book this person's flights</b></span><input type="checkbox" className="switch" checked={books} onChange={(e) => setBooks(e.target.checked)} /></label>
        <div className="cs-two">
        <label className="field"><span>Home airport</span><input value={home} maxLength={3} placeholder="YYZ" onChange={(e) => setHome(e.target.value.toUpperCase())} /></label>
        <label className="field"><span>Binder</span><select value={pilotId ?? ''} onChange={(e) => setPilotId(e.target.value ? Number(e.target.value) : null)}>
          <option value="">None</option>{data.pilots.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
        </div>
        <div className="col" style={{ gap: 6 }}>
          <b className="cs-label-text">Travel preferences</b>
          {tags.length > 0 && <div className="chips">{tags.map((t) => <button key={t} className="chip on" onClick={() => setTags(tags.filter((x) => x !== t))} aria-label={`Remove the tag ${t}`}>{t} ✕</button>)}</div>}
          <div className="cs-add">
            <input value={tag} maxLength={40} placeholder="Air Canada only" aria-label="New preference" onChange={(e) => setTag(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); add(tag); } }} data-testid="rot-tag-input" />
            <button className="btn" disabled={!tag.trim() || tags.length >= 12} onClick={() => add(tag)} data-testid="rot-tag-add">Add</button>
          </div>
          {used.length > 0 && <div className="chips">{used.map((t) => <button key={t} className="chip" disabled={tags.length >= 12} onClick={() => add(t)}>+ {t}</button>)}</div>}
        </div>
        <Foot danger={data.sheet?.groups.some((g) => g.people.includes(person.id)) && <button className="btn danger" disabled={busy} onClick={() => (daysHere && !sure ? setSure(true) : remove())} data-testid="rot-person-remove">{sure ? `Remove, and clear ${daysHere} day${daysHere === 1 ? '' : 's'}` : `Remove from ${monthName(data.month)}`}</button>}>
          <button className="btn primary" disabled={busy} onClick={async () => { if (await run(() => api.patch(`/rotations/people/${person.id}`, { homeAirport: home, booksFlights: books, pilotId, tags }))) onSaved(`${person.name} saved.`); }}>Save</button>
        </Foot>
      </div>
    </Modal>
  );
}

export function DayForm({ data, person, day, code, onClose, onSaved }: { data: Data; person: Person; day: string; code: string | null; onClose: () => void; onSaved: (m: string) => void }) {
  const { busy, err, run } = useAction();
  const [to, setTo] = useState(day);
  const ends: string[] = [];
  for (let x = day; x <= data.last; x = addDays(x, 1)) ends.push(x);
  const set = async (c: string | null) => {
    if (await run(() => api.put('/rotations/days', { personId: person.id, day, to, code: c })))
      onSaved(`${person.name}, ${dayText(day)}${to !== day ? ` to ${dayText(to)}` : ''}: ${c ?? 'cleared'}.`);
  };
  const chip = (c: Code): ReactNode => (
    <button key={c.code} className={`cs-pick${c.code === code ? ' on' : ''}`} disabled={busy} onClick={() => set(c.code)} aria-label={c.label ? `${c.code}: ${c.label}` : c.code}>
      <span className="rot-code" style={codeStyle(c.color)}>{c.code}</span><span>{c.label}</span>
    </button>
  );
  const pr = data.rest.protected.find((x) => x.personId === person.id && x.day === day);
  return (
    <Modal title={`${person.name}, ${dayText(day)}`} onClose={onClose}>
      <div className="col">
        {err && <div className="flash err">{err}</div>}
        <label className="cs-until"><span>Through</span><select value={to} onChange={(e) => setTo(e.target.value)} data-testid="rot-day-to">
          {ends.map((x) => <option key={x} value={x}>{x === day ? 'This day only' : dayText(x)}</option>)}</select></label>
        {pr && <span className="small muted">Protected day off, next to a {RULE[pr.rule].name.toLowerCase()} rotation</span>}
        {codeGroups(data.settings.codes).map((g) => (
          <div key={g.title} className="cs-pick-group"><b className="cs-label-text">{g.title}</b><div>{g.codes.map(chip)}</div></div>
        ))}
        {(code || to !== day) && <Foot danger={<button className="btn danger" disabled={busy} onClick={() => set(null)}>{to !== day ? 'Clear these days' : 'Clear this day'}</button>}>{null}</Foot>}
      </div>
    </Modal>
  );
}

/** Who the office flies in: tick a whole group (the jets, the medevac captains) or single people, with where each flies from. */
export function FlyInForm({ data, onClose, onSaved }: { data: Data; onClose: () => void; onSaved: (m: string) => void }) {
  const [on, setOn] = useState<Record<number, boolean>>(() => Object.fromEntries(data.people.map((p) => [p.id, p.booksFlights])));
  const [home, setHome] = useState<Record<number, string>>(() => Object.fromEntries(data.people.map((p) => [p.id, p.homeAirport ?? ''])));
  const { busy, err, run } = useAction();
  const byId = new Map(data.people.map((p) => [p.id, p]));
  // This month's people, as the imported schedule lists them. Choices made in earlier months are remembered.
  const groups: { name: string; people: Person[] }[] = (data.sheet?.groups ?? []).map((g) => ({ name: g.name, people: g.people.map((id) => byId.get(id)).filter((p): p is Person => !!p) }));

  const allOn = (g: { people: Person[] }) => g.people.length > 0 && g.people.every((p) => on[p.id]);
  async function save() {
    // Groups not on this month keep what was chosen for them before.
    const here = new Set(groups.map((g) => g.name.toLowerCase()));
    const flyGroups = [...(data.settings.flyGroups ?? []).filter((g) => !here.has(g.toLowerCase())), ...groups.filter((g) => g.name && allOn(g)).map((g) => g.name)];
    const people = groups.flatMap((g) => g.people).map((p) => ({ id: p.id, booksFlights: !!on[p.id], homeAirport: home[p.id] ?? '' }));
    const r = await run(() => api.put<{ changed: number }>('/rotations/fly-in', { groups: flyGroups, people }));
    if (r) onSaved(`Crew travel saved: ${groups.flatMap((g) => g.people).filter((p) => on[p.id]).length} people in ${monthName(data.month)}.`);
  }
  return (
    <Modal title="Crew travel" onClose={onClose}>
      <div className="col">
        {err && <div className="flash err">{err}</div>}
        {groups.filter((g) => g.people.length).map((g) => (
          <section key={g.name || 'none'} className="rot-crew">
            <div className="rot-crew-head">
              <b>{g.name || 'No group'}</b>
              <span className="small muted">{g.people.filter((p) => on[p.id]).length} of {g.people.length}</span>
              <button className="btn small" data-testid="rot-fly-group" aria-label={`${allOn(g) ? 'None' : 'All'} in ${g.name || 'No group'}`}
                onClick={() => { const v = !allOn(g); setOn({ ...on, ...Object.fromEntries(g.people.map((p) => [p.id, v])) }); }}>{allOn(g) ? 'None' : 'All'}</button>
            </div>
            {g.people.map((p) => (
              <div key={p.id} className={`rot-crew-row ${on[p.id] ? 'on' : ''}`}>
                <input type="checkbox" className="switch" checked={!!on[p.id]} onChange={() => setOn({ ...on, [p.id]: !on[p.id] })} aria-label={`Book flights for ${p.name}`} />
                <span className="grow">{p.name}</span>
                <input className="rot-fly-home" value={home[p.id] ?? ''} maxLength={3} placeholder="Airport" disabled={!on[p.id]} aria-label={`${p.name} flies from`} onChange={(e) => setHome({ ...home, [p.id]: e.target.value.toUpperCase() })} />
              </div>
            ))}
          </section>
        ))}
        <Foot><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={busy} onClick={save} data-testid="rot-fly-save">Save</button></Foot>
      </div>
    </Modal>
  );
}

/** Who sees each group of the published schedule in the PTR app: everyone, or only people with the jobs or aircraft
 *  picked (Taiyo, 16 Dec). People on a group always see it, and the office always sees everything. */
export function AudienceForm({ data, onClose, onSaved }: { data: Data; onClose: () => void; onSaved: (m: string) => void }) {
  const tags = useLoad(() => api.get<TagInfo[]>('/tags'));
  const groups = (data.sheet?.groups ?? []).filter((g) => g.name && g.people.length);
  const [pick, setPick] = useState<Record<string, number[]>>(() => Object.fromEntries(groups.map((g) => [g.name, data.settings.groupTags?.[g.name.toLowerCase()] ?? []])));
  const [openGroup, setOpenGroup] = useState<string | null>(null);
  const { busy, err, run } = useAction();
  if (!tags.data) return <Modal title="Who sees the schedule" onClose={onClose}><Loading error={tags.error} /></Modal>;
  const order = ['Job', 'Aircraft', 'Position'];
  const choices = tags.data.filter((t) => order.includes(t.category ?? '') || (t.kind === 'combined' && !t.category))
    .sort((a, b) => order.indexOf(a.category ?? 'Position') - order.indexOf(b.category ?? 'Position') || a.name.localeCompare(b.name));
  const toggle = (g: string, id: number) => setPick((x) => ({ ...x, [g]: x[g].includes(id) ? x[g].filter((y) => y !== id) : [...x[g], id] }));
  async function save() {
    const r = await run(() => api.put('/rotations/group-audience', { groups: groups.map((g) => ({ name: g.name, tags: pick[g.name] ?? [] })) }));
    if (r) onSaved('Saved.');
  }
  return (
    <Modal title="Who sees the schedule" onClose={onClose}>
      <div className="col">
        {err && <div className="flash err">{err}</div>}
        <span className="small muted">People always see their own group. The office sees every group.</span>
        <div className="cs-aud">
          {groups.map((g) => {
            const on = pick[g.name] ?? []; const isOpen = openGroup === g.name;
            return (
              <section key={g.name} data-testid="rot-audience-group">
                <button className="cs-aud-head" aria-expanded={isOpen} onClick={() => setOpenGroup(isOpen ? null : g.name)}>
                  <b className="grow">{g.name}</b><span className={on.length ? '' : 'muted'}>{on.length ? choices.filter((t) => on.includes(t.id)).map((t) => t.name).join(', ') : 'Everyone'}</span><span className="chev" aria-hidden="true">›</span>
                </button>
                {isOpen && <div className="cs-aud-body">
                  <div className="chips"><button type="button" className={`chip ${on.length ? '' : 'on'}`} aria-pressed={!on.length} onClick={() => setPick({ ...pick, [g.name]: [] })}>Everyone</button></div>
                  {['Job', 'Aircraft', 'Position'].map((cat) => { const list = choices.filter((t) => (t.category ?? 'Position') === cat); return list.length ? <div key={cat} className="col"><b className="cs-label-text">{cat}</b><div className="chips">{list.map((t) => <button type="button" key={t.id} className={`chip ${on.includes(t.id) ? 'on' : ''}`} aria-pressed={on.includes(t.id)} onClick={() => toggle(g.name, t.id)}>{t.name}</button>)}</div></div> : null; })}
                </div>}
              </section>
            );
          })}
        </div>
        <Foot><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={busy} onClick={save} data-testid="rot-audience-save">Save</button></Foot>
      </div>
    </Modal>
  );
}

interface OnboardGroup { group: string | null; position: string | null; medevac: boolean; people: { id: number; name: string; match: { pilotId: number; name: string } | null }[] }
interface OnboardChoice { include: boolean; linkTo: number | null; position: string; medevac: boolean }
/** Everyone on the month's schedule who isn't in PTR yet, added as pilots with their name and position only: no
 *  account, email, phone or anything personal (Taiyo, 16 Dec). Someone who may already be in PTR is linked instead. */
export function OnboardForm({ month, onClose, onSaved }: { month: string; onClose: () => void; onSaved: (m: string) => void }) {
  const d = useLoad(() => api.get<{ positions: string[]; groups: OnboardGroup[] }>(`/rotations/onboard?month=${month}`), [month]);
  const [pick, setPick] = useState<Record<number, OnboardChoice>>({});
  const { busy, err, run } = useAction();
  useEffect(() => {
    if (!d.data) return;
    const next: Record<number, OnboardChoice> = {};
    for (const g of d.data.groups) for (const p of g.people) next[p.id] = { include: true, linkTo: p.match?.pilotId ?? null, position: g.position ?? '', medevac: g.medevac };
    setPick(next);
  }, [d.data]);
  if (!d.data) return <Modal title="Create binders" onClose={onClose}><Loading error={d.error} /></Modal>;
  const set = (id: number, c: Partial<OnboardChoice>) => setPick((x) => ({ ...x, [id]: { ...x[id], ...c } }));
  const setGroup = (g: OnboardGroup, c: Partial<OnboardChoice>) => setPick((x) => { const y = { ...x }; for (const p of g.people) if (!y[p.id]?.linkTo) y[p.id] = { ...y[p.id], ...c }; return y; });
  const chosen = Object.entries(pick).filter(([, c]) => c.include);
  const missing = chosen.filter(([, c]) => !c.linkTo && !c.position).length;
  const adding = chosen.filter(([, c]) => !c.linkTo).length;
  async function save() {
    const people = chosen.map(([id, c]) => ({ personId: Number(id), linkTo: c.linkTo, position: c.linkTo ? null : c.position, medevac: c.medevac }));
    const r = await run(() => api.post<{ added: number; linked: number }>('/rotations/onboard', { people }));
    if (r) onSaved(`Added ${r.added} pilot${r.added === 1 ? '' : 's'} to PTR${r.linked ? `, and linked ${r.linked} already in it` : ''}.`);
  }
  const posSelect = (value: string, onChange: (v: string) => void, label: string, blank = 'Position') => (
    <select value={value} onChange={(e) => onChange(e.target.value)} aria-label={label}>
      <option value="">{blank}</option>{d.data!.positions.map((p) => <option key={p} value={p}>{p}</option>)}
    </select>
  );
  return (
    <Modal title="Create binders" onClose={onClose} wide>
      <div className="col" data-testid="rot-onboard-form">
        {err && <div className="flash err">{err}</div>}
        <span className="small muted">Name and position only. Add an email on the binder later to let someone sign in.</span>
        {!d.data.groups.length && <p className="muted">Everyone on this month has a binder.</p>}
        {d.data.groups.map((g) => (
          <div key={g.group ?? '-'} className="rot-crew">
            <div className="rot-crew-head">
              <b className="grow">{g.group ?? 'Not in a group'}</b>
              {g.people.length > 1 && posSelect('', (v) => v && setGroup(g, { position: v }), `Position for everyone in ${g.group ?? 'no group'}`, 'Position for all')}
              <label className="check"><input type="checkbox" checked={g.people.every((p) => pick[p.id]?.medevac)} onChange={(e) => setGroup(g, { medevac: e.target.checked })} /> Medevac</label>
            </div>
            {g.people.map((p) => { const c = pick[p.id]; if (!c) return null; return (
              <div key={p.id} className="rot-crew-row on cs-onboard" data-testid="rot-onboard-row">
                <label className="check grow"><input type="checkbox" checked={c.include} onChange={(e) => set(p.id, { include: e.target.checked })} aria-label={`Add ${p.name}`} /> {p.name}</label>
                {p.match && <div className="seg" role="group" aria-label={`${p.name}: new or already in PTR`}>
                  <button aria-pressed={c.linkTo != null} onClick={() => set(p.id, { linkTo: p.match!.pilotId })}>Same as {p.match.name}</button>
                  <button aria-pressed={c.linkTo == null} onClick={() => set(p.id, { linkTo: null })}>New pilot</button>
                </div>}
                {c.linkTo == null && <>
                  {posSelect(c.position, (v) => set(p.id, { position: v }), `Position of ${p.name}`)}
                  <label className="check"><input type="checkbox" checked={c.medevac} onChange={(e) => set(p.id, { medevac: e.target.checked })} aria-label={`${p.name}: medevac`} /> Medevac</label>
                </>}
              </div>
            ); })}
          </div>
        ))}
        {missing > 0 && <span className="small cs-bad">{missing} without a position</span>}
        <Foot><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={busy || !chosen.length || missing > 0} onClick={save} data-testid="rot-onboard-save">{adding ? `Create ${adding} binder${adding === 1 ? '' : 's'}` : 'Link binders'}</button></Foot>
      </div>
    </Modal>
  );
}

export function AddPersonForm({ data, onClose, onSaved }: { data: Data; onClose: () => void; onSaved: (m: string) => void }) {
  const inMonth = new Set((data.sheet?.groups ?? []).flatMap((g) => g.people));
  const others = data.people.filter((p) => !inMonth.has(p.id));
  // Pilots in PTR who aren't on this month, by name (someone on an earlier schedule is in `others` already).
  const onMonth = new Set(data.people.filter((p) => inMonth.has(p.id)).map((p) => p.name.toLowerCase()));
  const seen = new Set(others.map((p) => p.name.toLowerCase()));
  const fromPtr = data.pilots.filter((p) => !onMonth.has(p.name.toLowerCase()) && !seen.has(p.name.toLowerCase()));
  const everyone = [...others.map((p) => ({ name: p.name, group: p.group })), ...fromPtr.map((p) => ({ name: p.name, group: null as string | null }))];
  const groupNames = [...new Set([...(data.sheet?.groups ?? []).map((g) => g.name), ...data.people.map((p) => p.group ?? '')])].filter(Boolean);
  const [name, setName] = useState('');
  const [group, setGroup] = useState(groupNames[0] ?? '');
  const { busy, err, run } = useAction();
  const typed = name.trim().toLowerCase();
  const matches = everyone.filter((p) => p.name.toLowerCase().includes(typed));
  async function add() {
    if (await run(() => api.post(`/rotations/months/${data.month}/people`, { name: name.trim(), group: group || null }))) onSaved(`${name.trim()} added to ${monthName(data.month)}.`);
  }
  async function addAll() {
    const ok = await run(async () => { for (const p of everyone) await api.post(`/rotations/months/${data.month}/people`, { name: p.name, group: p.group ?? (group || null) }); return true; });
    if (ok) onSaved(`${everyone.length} people added to ${monthName(data.month)}.`);
  }
  return (
    <Modal title={`Add to ${monthName(data.month)}`} onClose={onClose}>
      <div className="col">
        {err && <div className="flash err">{err}</div>}
        <label className="field"><span>Name</span><input value={name} onChange={(e) => setName(e.target.value)} autoFocus data-testid="rot-add-name" /></label>
        {matches.length > 0 && !matches.some((p) => p.name.toLowerCase() === typed) && <div className="cs-names">{matches.map((p) => <button key={p.name} onClick={() => { setName(p.name); if (p.group) setGroup(p.group); }}><span className="grow">{p.name}</span>{p.group && <span className="small muted">{p.group}</span>}</button>)}</div>}
        <label className="field"><span>Group</span><input list="rot-groups" value={group} onChange={(e) => setGroup(e.target.value)} data-testid="rot-add-group" />
          <datalist id="rot-groups">{groupNames.map((g) => <option key={g} value={g} />)}</datalist></label>
        <Foot>{everyone.length > 1 && <button className="btn" disabled={busy} onClick={addAll} data-testid="rot-add-all">Add all {everyone.length}</button>}<button className="btn primary" disabled={busy || name.trim().length < 2} onClick={add} data-testid="rot-add-save">Add</button></Foot>
      </div>
    </Modal>
  );
}

interface Proposal { personId: number | null; name: string | null; kind: 'in' | 'home'; day: string | null; rotation: { start: string; end: string; codes: string[] } | null; legs: Leg[]; confirmation: string | null; why: string }
interface ReadBack { passenger: string | null; reference: string | null; legs: Leg[]; proposals: Proposal[]; fileName: string | null }

/** A Melon itinerary (the calendar file, the PDF, or the email pasted in): its flights, matched to the person and
 *  rotation, checked by the office before anything is saved. */
export function ItineraryForm({ data, onClose, onSaved }: { data: Data; onClose: () => void; onSaved: (m: string) => void }) {
  const [read, setRead] = useState<ReadBack | null>(null);
  const [paste, setPaste] = useState('');
  const [picks, setPicks] = useState<{ personId: number | null; day: string | null; on: boolean }[]>([]);
  const { busy, err, run } = useAction();
  const got = (r: ReadBack | undefined) => { if (r) { setRead(r); setPicks(r.proposals.map((p) => ({ personId: p.personId, day: p.day, on: !!p.personId && !!p.day }))); } };
  async function upload(f: File) { const fd = new FormData(); fd.append('file', f); got(await run(() => api.upload<ReadBack>('/rotations/itinerary', fd))); }
  const rotsOf = (personId: number | null, kind: 'in' | 'home') => data.rotations.filter((r) => r.personId === personId && !(kind === 'in' ? r.startsBefore : r.endsAfter));
  const existing = (personId: number | null, kind: 'in' | 'home', day: string | null) => data.rotations.find((r) => r.personId === personId && (kind === 'in' ? r.start : r.end) === day)?.[kind === 'in' ? 'flyIn' : 'flyHome'].booking;
  async function save() {
    let n = 0;
    for (const [i, p] of read!.proposals.entries()) {
      const k = picks[i];
      if (!k.on || !k.personId || !k.day) continue;
      if (!(await run(() => api.put('/rotations/bookings', { personId: k.personId, kind: p.kind, day: k.day, status: 'booked', legs: p.legs, confirmation: p.confirmation, note: existing(k.personId, p.kind, k.day)?.note ?? null })))) return;
      n++;
    }
    onSaved(`Saved ${n} booking${n === 1 ? '' : 's'} from the itinerary.`);
  }
  const people = data.people.filter((p) => p.booksFlights).concat(data.people.filter((p) => !p.booksFlights));
  return (
    <Modal title="Upload itinerary" onClose={onClose} wide>
      <div className="col">
        {err && <div className="flash err">{err}</div>}
        {!read ? (
          <>
            <FileDrop label="Choose or drop the itinerary" types="PDF, photo, email or calendar file" accept=".ics,.pdf,.eml,.txt,.html,.png,.jpg,.jpeg,text/calendar,application/pdf,image/png,image/jpeg" busy={busy} onFile={upload} testid="rot-itin-file" />
            <span className="small muted">Calendar files don't include a name. Put the traveller's name in the file name.</span>
            <label className="field"><span>Or paste the email</span><textarea value={paste} onChange={(e) => setPaste(e.target.value)} /></label>
            {paste.trim() && <Foot><button className="btn primary" disabled={busy} onClick={async () => got(await run(() => api.post<ReadBack>('/rotations/itinerary', { text: paste })))}>Read email</button></Foot>}
          </>
        ) : (
          <>
            <div className="small">{read.passenger ? <>For <b>{read.passenger}</b></> : 'No name found'}{read.reference ? <> · Confirmation <b>{read.reference}</b></> : ''}{read.fileName ? <span className="muted"> · {read.fileName}</span> : ''}</div>
            {read.proposals.map((p, i) => {
              const k = picks[i];
              const set = (x: Partial<typeof k>) => setPicks(picks.map((y, j) => (j === i ? { ...y, ...x } : y)));
              const rots: { start: string; end: string; codes: string[] }[] = rotsOf(k.personId, p.kind);
              // The rotation it was matched to can be in another month than the one on screen.
              if (p.rotation && k.personId === p.personId && !rots.some((r) => r.start === p.rotation!.start)) rots.push(p.rotation);
              const before = existing(k.personId, p.kind, k.day);
              return (
                <section key={i} className={`cs-itin${k.on ? ' on' : ''}`} data-testid="rot-itin-part">
                  <label className="check"><input type="checkbox" checked={k.on} onChange={(e) => set({ on: e.target.checked })} /> <b>Flight {p.kind === 'in' ? 'in' : 'home'}</b></label>
                  <div className="small">{p.legs.map((l) => <div key={l.flight + l.date}>{l.flight} · {l.from} → {l.to} · {dayText(l.date)} {clock(l.departs)}{l.arrives ? ` → ${clock(l.arrives)}` : ''}</div>)}</div>
                  <div className="cs-two">
                    <label className="field"><span>Who</span><select value={k.personId ?? ''} onChange={(e) => { const id = e.target.value ? Number(e.target.value) : null; set({ personId: id, day: null, on: false }); }} aria-label="Who">
                      <option value="">Pick a person</option>{people.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select></label>
                    <label className="field"><span>Rotation</span><select value={k.day ?? ''} onChange={(e) => set({ day: e.target.value || null, on: !!e.target.value })} aria-label="Rotation" disabled={!k.personId}>
                      <option value="">Pick a rotation</option>{rots.map((r) => <option key={r.start} value={p.kind === 'in' ? r.start : r.end}>{dayText(r.start)} – {dayText(r.end)} ({r.codes.join(', ')})</option>)}</select></label>
                  </div>
                  {p.why && k.personId === p.personId && k.day === p.day && <span className="small" style={{ color: 'var(--warn)' }}>{p.why}</span>}
                  {before && <span className="small muted">Replaces what was saved: {before.status === 'booked' ? before.legs.map((l) => l.flight).join(' + ') || 'a booking' : 'Not needed'}{before.confirmation ? ` (${before.confirmation})` : ''}.</span>}
                </section>
              );
            })}
            <Foot><button className="btn" onClick={() => setRead(null)}>Choose another file</button><button className="btn primary" disabled={busy || !picks.some((k) => k.on && k.personId && k.day)} onClick={save} data-testid="rot-itin-save">Save</button></Foot>
          </>
        )}
      </div>
    </Modal>
  );
}
