// The crew schedule: the pilots' schedule month by month, imported from the office's spreadsheet or built here, and the
// flights booked for each rotation. For the people the office books (medevac captains), a flight in has to land in
// Winnipeg by 2:00 PM the day before the rotation starts at 00:00, and a flight home leaves after its last day; anything
// not booked is flagged. Booking is done with the travel agency as before. Server: lib/rotations.ts, routes/rotations.ts.
// The dialogs are in RotationForms.tsx, the planner in RotationEditor.tsx.
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { api } from '../api';
import { Flash, Help, Loading, useAction, useLoad } from '../ui';

import { MONTHS, DOW, addDays, dayText, monthName, nextMonth, prevMonth, clock, inkOn, codeStyle, daysOf, isWeekend, shortDay, untilText, RULE, codeGroups, Tags, BADGE, tasksOf, CodeChips, GridHead, Plane, rowsInView, showToday, useDrawn } from './rotationShared';
import type { Code, Finding, Leg, Person, Data, Task } from './rotationShared';
import { AddPersonForm, AudienceForm, BookingForm, DayForm, FlyInForm, ImportForm, ItineraryForm, OnboardForm, PersonForm, SettingsForm } from './RotationForms';
import { SchedulePlanner } from './RotationEditor';
import './rotations.css';

type View = 'schedule' | 'flights' | 'rest';
type Dialog = 'import' | 'settings' | 'itinerary' | 'flyin' | 'audience' | 'addperson' | 'onboard';

export function Rotations() {
  const [month, setMonth] = useState<string | null>(null);
  const d = useLoad(() => api.get<Data>(`/rotations${month ? `?month=${month}` : ''}`), [month]);
  // Links to the page (reminders, the dashboard) can open one part of it: /rotations?view=flights.
  const [view, setView] = useState<View>(() => { const v = new URLSearchParams(location.search).get('view'); return v === 'flights' || v === 'rest' ? v : 'schedule'; });
  const [focus, setFocus] = useState<{ personId: number; day: string } | null>(null);
  const [open, setOpen] = useState<Task | null>(null);
  const [modal, setModal] = useState<Dialog | null>(null);
  const [personOpen, setPersonOpen] = useState<Person | null>(null);
  const [dayOpen, setDayOpen] = useState<{ person: Person; day: string; code: string | null } | null>(null);
  const [flash, setFlash] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [printing, setPrinting] = useState(false);
  const { busy, err, run } = useAction();

  const data = d.data;
  // People on this month's schedule who aren't in PTR yet.
  const notInPtr = useMemo(() => {
    if (!data?.sheet || !data.canOnboard) return 0;
    const ids = new Set([...data.sheet.groups.flatMap((g) => g.people), ...data.days.map((x) => x.personId)]);
    return data.people.filter((p) => ids.has(p.id) && p.pilotId == null).length;
  }, [data]);
  const tasks = useMemo(() => (data ? tasksOf(data.rotations, data.first, data.last) : []), [data]);
  const todo = tasks.filter((t) => t.c.state === 'missing' || t.c.state === 'late');

  // The schedule is drawn again only when it changes, not each time a window opens over it.
  const addPerson = useCallback(() => setModal('addperson'), []);
  const openDay = useCallback((person: Person, day: string, code: string | null) => setDayOpen({ person, day, code }), []);

  /** Prints the month on its own: the schedule, the legend, every flight with its details, and the rest check. The sheet
   *  is as big as the page itself, so it is made when it is asked for. */
  function printSchedule() {
    flushSync(() => setPrinting(true));
    document.body.classList.add('print-rot');
    const after = () => { document.body.classList.remove('print-rot'); setPrinting(false); window.removeEventListener('afterprint', after); };
    window.addEventListener('afterprint', after);
    window.print();
  }
  /** Opens the planner on this month; a month that isn't on the schedule yet is started first (with last month's people). */
  async function build() {
    if (!data) return;
    if (!data.sheet && !(await run(() => api.post('/rotations/months', { month: data.month })))) return;
    setFlash(null); setView('schedule'); setEditing(true);
    if (!data.sheet) d.reload();
  }
  function done(msg: string | null) { setFlash(msg); setEditing(false); setOpen(null); setModal(null); setPersonOpen(null); setDayOpen(null); d.reload(); }
  if (!data) return <><h1>Crew schedule</h1><Loading error={d.error} /></>;
  const m = data.month;
  const planning = editing && !!data.sheet;

  return (
    <>
      <div className="cs">
        {/* While the schedule is being changed, only the planner's own buttons show: nothing else can drop the changes. */}
        {!planning && (
          <div className="row between cs-top">
            <h1>Crew schedule</h1>
            <div className="row cs-actions">
              <More>
                <button onClick={() => setModal('import')} data-testid="rot-import">Import spreadsheet</button>
                {data.months.length > 0 && <button onClick={() => setModal('itinerary')} data-testid="rot-itinerary">Upload itinerary</button>}
                {data.sheet && <button onClick={printSchedule} data-testid="rot-print">Print</button>}
                {data.sheet && <><hr />
                  <button onClick={() => setModal('flyin')} data-testid="rot-flyin">Crew travel</button>
                  <button onClick={() => setModal('audience')} data-testid="rot-audience">Who sees it</button>
                  {notInPtr > 0 && <button onClick={() => setModal('onboard')} data-testid="rot-onboard">Create binders <b className="cs-n">{notInPtr}</b></button>}</>}
                <hr />
                <button onClick={() => setModal('settings')} data-testid="rot-settings">Settings</button>
              </More>
              {data.months.length > 0 && <button className="btn primary" disabled={busy} onClick={build} data-testid="rot-build">{data.draft ? <>Open draft <b className="cs-n" data-testid="rot-draft-count">{data.draft.changes.length}</b></> : 'Edit schedule'}</button>}
            </div>
          </div>
        )}
        <Flash msg={flash} onClose={() => setFlash(null)} />
        {err && <div className="flash err">{err}</div>}
        {!data.months.length ? (
          <Empty title="No schedule yet" testid="rot-empty">
            <button className="btn primary" onClick={() => setModal('import')}>Import spreadsheet</button>
            <button className="btn" disabled={busy} onClick={build} data-testid="rot-build-first">Start {monthName(m)}</button>
          </Empty>
        ) : planning ? (
          <SchedulePlanner key={m} data={data} onAdd={() => setModal('addperson')} onLeave={(msg) => { setEditing(false); setFlash(msg); d.reload(); }} />
        ) : (
          <>
            <div className="cs-bar">
              <div className="cs-month">
                <button className="icon-btn" aria-label="Previous month" onClick={() => setMonth(prevMonth(m))}><Arrow left /></button>
                <h2 key={m} aria-live="polite">{MONTHS[Number(m.slice(5)) - 1]} <span>{m.slice(0, 4)}</span></h2>
                <button className="icon-btn" aria-label="Next month" onClick={() => setMonth(nextMonth(m))}><Arrow /></button>
                {m !== data.today.slice(0, 7) && <button className="btn small" onClick={() => setMonth(data.today.slice(0, 7))}>This month</button>}
              </div>
              <div className="tabs" role="group" aria-label="View">
                {([['schedule', 'Schedule', 0], ['flights', 'Flights', todo.length], ['rest', 'Rest check', data.rest.findings.length]] as const).map(([v, label, n]) => (
                  <button key={v} className={view === v ? 'on' : ''} aria-pressed={view === v} aria-label={label} onClick={() => { setFocus(null); setView(v); }} data-testid={`rot-tab-${v}`}>{label}{n > 0 && <b className={`cs-n${v === 'rest' ? ' bad' : ''}`}>{n}</b>}</button>
                ))}
              </div>
            </div>
            {data.strays.length > 0 && (
              <section className="card cs-strays" data-testid="rot-strays">
                <b>{data.strays.length === 1 ? '1 booked flight no longer fits the schedule' : `${data.strays.length} booked flights no longer fit the schedule`}</b>
                {data.strays.map((s) => (
                  <div key={s.id} className="cs-stray">
                    <Plane kind={s.kind} state="late" />
                    <span className="grow"><b>{s.name}</b> <span className="muted">{s.kind === 'in' ? 'in for' : 'home after'} {dayText(s.day)}</span></span>
                    <span className="muted small">{s.legs.map((l) => l.flight).filter(Boolean).join(' + ')}{s.confirmation ? ` · ${s.confirmation}` : ''}</span>
                    <button className="btn small" disabled={busy} onClick={async () => { if (await run(() => api.del(`/rotations/bookings/${s.id}`))) done('Booking removed.'); }}>Remove</button>
                  </div>
                ))}
              </section>
            )}
            {!data.sheet && (view === 'flights' ? !tasks.length : view === 'rest' ? !data.rest.findings.length : true) ? (
                <Empty title={`Nothing scheduled for ${monthName(m)}`}>
                  <button className="btn primary" onClick={() => setModal('import')}>Import spreadsheet</button>
                  <button className="btn" disabled={busy} data-testid="rot-start-month" onClick={build}>{data.months[0] < m ? "Start with last month's crew" : `Start ${monthName(m)}`}</button>
                </Empty>
              ) : view === 'flights' ? <Flights key={m} data={data} tasks={tasks} onOpen={setOpen} />
              : view === 'rest' ? <RestCheck key={m} data={data} onShow={(f) => { setMonth(f.day.slice(0, 7)); setFocus({ personId: f.personId, day: f.day }); setView('schedule'); }} />
              : <Grid key={m} data={data} focus={focus} onAdd={addPerson} onPerson={setPersonOpen} onDay={openDay} onTask={setOpen} />}
          </>
        )}
        {open && <BookingForm data={data} task={open} onClose={() => setOpen(null)} onSaved={done}
          onDay={() => { const person = data.people.find((p) => p.id === open.r.personId); const day = open.c.needBy; if (person && day >= data.first && day <= data.last) { setOpen(null); setView('schedule'); setDayOpen({ person, day, code: data.days.find((x) => x.personId === person.id && x.day === day)?.code ?? null }); } }} />}
        {modal === 'import' && <ImportForm onClose={() => setModal(null)} onDone={(msg, mo) => { setMonth(mo); setView('schedule'); done(msg); }} />}
        {modal === 'itinerary' && <ItineraryForm data={data} onClose={() => setModal(null)} onSaved={done} />}
        {modal === 'flyin' && <FlyInForm data={data} onClose={() => setModal(null)} onSaved={done} />}
        {modal === 'audience' && <AudienceForm data={data} onClose={() => setModal(null)} onSaved={done} />}
        {modal === 'addperson' && <AddPersonForm data={data} onClose={() => setModal(null)} onSaved={editing ? () => { setModal(null); d.reload(); } : done} />}
        {modal === 'onboard' && <OnboardForm month={data.month} onClose={() => setModal(null)} onSaved={done} />}
        {modal === 'settings' && <SettingsForm data={data} onClose={() => setModal(null)} onSaved={done} />}
        {personOpen && <PersonForm data={data} person={personOpen} onClose={() => setPersonOpen(null)} onSaved={done} />}
        {dayOpen && <DayForm data={data} {...dayOpen} onClose={() => setDayOpen(null)} onSaved={done} />}
      </div>
      {data.sheet && printing && <PrintSheet data={data} tasks={tasks} />}
    </>
  );
}

const Arrow = ({ left }: { left?: boolean }) => <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={left ? 'm15 5-7 7 7 7' : 'm9 5 7 7-7 7'} /></svg>;

function Empty({ title, testid, children }: { title: string; testid?: string; children: ReactNode }) {
  return <section className="card cs-empty" data-testid={testid}><svg viewBox="0 0 24 24" width="36" height="36" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M4 6h16v14H4zM4 10.5h16M8.5 3.5V8M15.5 3.5V8" /></svg><h2>{title}</h2><div className="row">{children}</div></section>;
}

/** Everything that isn't done every day. Closes when something in it is picked, or on a press outside it. */
function More({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDetailsElement>(null);
  const close = () => { if (ref.current) ref.current.open = false; };
  useEffect(() => {
    const out = (e: Event) => { if (!ref.current?.contains(e.target as Node)) close(); };
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
    document.addEventListener('pointerdown', out); document.addEventListener('keydown', esc);
    return () => { document.removeEventListener('pointerdown', out); document.removeEventListener('keydown', esc); };
  }, []);
  return (
    <details className="more-menu" ref={ref}>
      <summary className="btn" data-testid="rot-more">More <svg viewBox="0 0 12 12" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m2.5 4.5 3.5 3.5 3.5-3.5" /></svg></summary>
      <div className="menu" onClick={close}>{children}</div>
    </details>
  );
}

/** The month's flights by the day they are needed: who, from where to where, by when, for which rotation. */
function Flights({ data, tasks, onOpen }: { data: Data; tasks: Task[]; onOpen: (t: Task) => void }) {
  const [filter, setFilter] = useState<'todo' | 'booked' | 'all'>('todo');
  const todo = tasks.filter((t) => t.c.state === 'missing' || t.c.state === 'late');
  const booked = tasks.filter((t) => t.c.state === 'booked' || t.c.state === 'not_needed');
  const shown = filter === 'todo' ? todo : filter === 'booked' ? booked : tasks;
  const soon = addDays(data.today, 7);
  return (
    <>
      <div className="chips" role="group" aria-label="Show">
        {([['todo', 'To book', todo.length], ['booked', 'Booked', booked.length], ['all', 'All', tasks.length]] as const).map(([f, label, n]) => (
          <button key={f} className={`chip ${filter === f ? 'on' : ''}`} aria-pressed={filter === f} onClick={() => setFilter(f)} data-testid={`rot-${f}`}>{label} <b>{n}</b></button>
        ))}
      </div>
      {!shown.length ? <section className="card cs-none">{filter === 'todo' ? 'All flights are booked.' : 'No flights.'}</section> : (
        <section className="card cs-flights" key={filter}>
          {shown.map((t, i) => {
            const { r, kind, c } = t;
            const first = i === 0 || shown[i - 1].c.needBy !== c.needBy;
            const isOpen = c.state === 'missing' || c.state === 'late';
            const urgent = isOpen && c.needBy <= soon;
            const [from, to] = kind === 'in' ? [r.homeAirport, data.settings.airport] : [data.settings.airport, r.homeAirport];
            return (
              <button key={`${r.personId}-${kind}-${r.start}`} className={`cs-flight${first ? ' first' : ''}`} onClick={() => onOpen(t)} data-testid="rot-row">
                <span className="cs-when">{first && <><b>{shortDay(c.needBy)}</b><i>{dayText(c.needBy).slice(0, 3)}</i>{urgent && <em>{untilText(data.today, c.needBy)}</em>}</>}</span>
                <span className="cs-who"><b>{r.name}</b><Tags tags={data.people.find((p) => p.id === r.personId)?.tags} /></span>
                <span className="cs-route"><Plane kind={kind} state={c.state} /><span className="sr">{kind === 'in' ? 'Flight in' : 'Flight home'} </span>{from || to ? <b>{from ?? '?'} → {to ?? '?'}</b> : null}</span>
                <span className="cs-need">{c.state === 'missing' ? (kind === 'in' ? `Land by ${clock(data.settings.arriveBy)}` : `Leave ${shortDay(c.needBy)} or later`) : c.says}{c.booking?.confirmation && <span className="cs-ref">{c.booking.confirmation}</span>}</span>
                <span className="cs-rot"><CodeChips codes={r.codes} all={data.settings.codes} /><span className="small muted">{r.start === r.end ? shortDay(r.start) : `${shortDay(r.start)} to ${shortDay(r.end)}`}</span></span>
                <span className="cs-state"><span className={`badge ${c.state === 'missing' && !urgent ? 'b-pending' : BADGE[c.state].cls}`}>{BADGE[c.state].text}</span></span>
                <span className="chev" aria-hidden="true">›</span>
              </button>
            );
          })}
        </section>
      )}
    </>
  );
}

/** What the rest check found, person by person: their month as a strip with the days past the limit in red, and under it
 *  each problem with its fix. Tap a problem for the rule and to see it on the schedule. */
function RestCheck({ data, onShow }: { data: Data; onShow: (f: Finding) => void }) {
  const { medevac, sked } = data.settings.rest;
  const { findings, notes } = data.rest;
  const [open, setOpen] = useState<string | null>(null);
  const days = daysOf(data);
  const off = new Set(data.settings.codes.filter((c) => c.kind === 'off').map((c) => c.code.toUpperCase()));
  const work = new Set(data.days.filter((d) => !off.has(d.code.toUpperCase())).map((d) => `${d.personId}|${d.day}`));
  // People in the order of the schedule, each with their problems.
  const order = new Map((data.sheet?.groups.flatMap((g) => g.people) ?? []).map((id, i) => [id, i]));
  const groups = [...new Set(findings.map((f) => f.personId))].sort((x, y) => (order.get(x) ?? 1e9) - (order.get(y) ?? 1e9)).map((id) => findings.filter((f) => f.personId === id));
  /** The days a problem is about: the work past the most allowed. */
  const marked = (f: Finding, day: string) => day >= f.day && day <= f.to && work.has(`${f.personId}|${day}`);
  return (
    <section className="card cs-rest" data-testid="rot-rest">
      <div className="cs-rest-rules">
        <span><b>Medevac</b> {medevac.days} days off in a row in every {medevac.window}</span>
        <span><b>Sked and charter</b> {sked.days} days off in a row in every {sked.window}</span>
        <Help label="What is checked">
          <p style={{ marginTop: 0 }}>Medevac: {RULE.medevac.ref}. Sked and charter: {RULE.sked.ref}. Training counts as work.</p>
          <p>Protected days around a rotation are company planning, not a rule of their own.</p>
          <p style={{ marginBottom: 0 }}>Duty hours and flight time are not checked here.</p>
        </Help>
      </div>
      {groups.length === 0 ? <div className="cs-none">No rest problems in {monthName(data.month)}.</div> : (
        <>
          <div className="cs-rest-row axis" aria-hidden="true"><span /><span className="cs-strip">{days.map((d) => { const n = Number(d.slice(8)); return <i key={d}>{n % 7 === 1 ? n : ''}</i>; })}</span></div>
          {groups.map((list) => (
            <div key={list[0].personId} className="cs-rest-row" data-testid="rot-rest-person">
              <span className="cs-rest-who"><b>{list[0].name}</b><span className="small muted">{[...new Set(list.map((f) => RULE[f.rule].name))].join(', ')}</span></span>
              <div className="cs-rest-body">
                <span className="cs-strip" aria-hidden="true">{days.map((d) => <i key={d} title={dayText(d)} className={`${work.has(`${list[0].personId}|${d}`) ? 'w' : 'o'}${list.some((f) => marked(f, d)) ? ' bad' : ''}`} />)}</span>
                {list.map((f) => {
                  const k = `${f.personId}|${f.kind}|${f.from}`;
                  return (
                    <div key={k}>
                      <button className="cs-finding" aria-expanded={open === k} onClick={() => setOpen(open === k ? null : k)} data-testid="rot-finding">
                        <span className="grow"><b>{f.title}</b> <span className="muted">{f.from >= f.to ? shortDay(f.from) : `${shortDay(f.from)} to ${shortDay(f.to)}`}</span></span>
                        <span className="cs-fix">{f.fix}</span>
                        <span className="chev" aria-hidden="true">›</span>
                      </button>
                      {open === k && (
                        <div className="cs-finding-more" data-testid="rot-finding-more">
                          <p>{f.says}</p>
                          <div className="row"><button className="btn small" onClick={() => onShow(f)}>Show on schedule</button><span className="small muted">{f.ref}</span></div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
          <div className="cs-key small" aria-hidden="true"><span><i className="w" />Work</span><span><i className="o" />Day off</span><span><i className="w bad" />Over the limit</span></div>
        </>
      )}
      {notes.length > 0 && <div className="cs-note small muted">{notes.join(' ')}</div>}
    </section>
  );
}

/** The month, a row per person. Days in a row on one code are one bar; a plane marks each travel day; the days off kept
 *  around each rotation are hatched. */
const Grid = memo(function Grid({ data, focus, onAdd, onPerson, onDay, onTask }: { data: Data; focus: { personId: number; day: string } | null; onAdd: () => void; onPerson: (p: Person) => void; onDay: (p: Person, day: string, code: string | null) => void; onTask: (t: Task) => void }) {
  const days = daysOf(data);
  const code = new Map(data.days.map((x) => [`${x.personId}|${x.day}`, x.code]));
  const codes = new Map(data.settings.codes.map((c) => [c.code, c]));
  const people = new Map(data.people.map((p) => [p.id, p]));
  const travel = new Map<string, Task>();
  for (const r of data.rotations) if (r.booksFlights) for (const [kind, c] of [['in', r.flyIn], ['home', r.flyHome]] as const) if (c.state !== 'not_ours' && c.state !== 'unknown') travel.set(`${r.personId}|${c.needBy}`, { r, kind, c });
  const prot = new Map(data.rest.protected.map((x) => [`${x.personId}|${x.day}`, x]));
  const flagged = new Set(data.rest.findings.map((f) => f.personId));
  const used = data.settings.codes.filter((c) => data.days.some((x) => x.code === c.code));
  useEffect(() => { if (focus) document.querySelector('.rot-grid td.focus')?.scrollIntoView({ block: 'center', inline: 'center' }); }, [focus, data.month]);
  const wrap = useRef<HTMLDivElement>(null);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useLayoutEffect(() => { if (!focus) showToday(wrap.current); }, []);
  const atOnce = rowsInView(42);
  let row = 0;
  return (
    <section className="card rot-grid-card">
      <div className="rot-grid-wrap" ref={wrap}>
        <table className="rot-grid cs-month-grid">
          <GridHead data={data} days={days} />
          <tbody>
            {(data.sheet?.groups ?? []).filter((g) => g.people.some((id) => people.has(id))).map((g) => [
              g.name ? <tr key={`g-${g.name}`} className="rot-group"><th colSpan={days.length + 1}><span>{g.name}</span></th></tr> : null,
              ...g.people.map((id) => {
                const p = people.get(id);
                if (!p) return null;
                return <GridRow key={`${g.name}-${id}`} p={p} days={days} today={data.today} code={code} codes={codes} travel={travel} prot={prot} flagged={flagged.has(id)}
                  focus={focus?.personId === id ? focus.day : null} atOnce={row++ < atOnce} onPerson={onPerson} onDay={onDay} onTask={onTask} />;
              }),
            ])}
          </tbody>
        </table>
      </div>
      <div className="cs-foot">
        <button className="btn small" onClick={onAdd} data-testid="rot-add-person">Add person</button>
        <span className="cs-key small">
          <span><Plane kind="in" state="missing" />To book</span><span><Plane kind="in" state="booked" />Booked</span>{[...travel.values()].some((t) => t.c.state === 'late') && <span><Plane kind="in" state="late" />Check</span>}<span><i className="rot-prot" />Protected day off</span>
        </span>
        {data.sheet?.file && <span className="small muted cs-src">{data.sheet.file}, {new Date(data.sheet.importedAt).toLocaleDateString('en-CA', { month: 'short', day: 'numeric' })}</span>}
      </div>
      <details className="cs-codes">
        <summary className="small" data-testid="rot-key-open">Codes<span className="cs-used">{used.map((c) => <CodeTag key={c.code} c={c} />)}</span></summary>
        <div className="cs-codes-all small" data-testid="rot-key">
          {codeGroups(data.settings.codes).map((g) => <div key={g.title}><b>{g.title}</b>{g.codes.map((c) => <span key={c.code}><CodeTag c={c} />{c.label}</span>)}</div>)}
        </div>
      </details>
    </section>
  );
});

/** One person's month. */
function GridRow({ p, days, today, code, codes, travel, prot, flagged, focus, atOnce, onPerson, onDay, onTask }: {
  p: Person; days: string[]; today: string; code: Map<string, string>; codes: Map<string, Code>; travel: Map<string, Task>; prot: Map<string, Data['rest']['protected'][number]>; flagged: boolean;
  /** The day to point at on this row. */
  focus: string | null; atOnce: boolean; onPerson: (p: Person) => void; onDay: (p: Person, day: string, code: string | null) => void; onTask: (t: Task) => void;
}) {
  const { row, drawn } = useDrawn(atOnce || !!focus);
  const id = p.id;
  const at = (i: number) => (i < 0 || i >= days.length ? null : code.get(`${id}|${days[i]}`) ?? null);
  let start = 0;
  return (
    <tr ref={row} className={focus ? 'focus' : undefined}>
      <th className="rot-name"><div>
        <button onClick={() => onPerson(p)} aria-label={p.name}>{p.name}</button>{flagged && <span className="rot-flag" title="Rest problem" aria-label="Rest problem">!</span>}
        <span className="cs-sub">{p.homeAirport && <span>{p.homeAirport}</span>}{!p.homeAirport && p.booksFlights && <span className="warn">No airport</span>}<Tags tags={p.tags} /></span>
      </div></th>
      {!drawn ? <td colSpan={days.length} /> : days.map((x, i) => {
        const c = at(i);
        const k = c ? codes.get(c) : undefined;
        const t = travel.get(`${id}|${x}`);
        const pr = prot.get(`${id}|${x}`);
        // A day off (or nothing) with a flight on it shows the flight; work with a flight keeps its code.
        const isOff = !c || k?.kind === 'off';
        const flight = !!t && isOff;
        const joins = (j: number) => at(j) === c && !(isOff && travel.has(`${id}|${days[j]}`));
        const a = !!c && !flight && !joins(i - 1); const z = !!c && !flight && !joins(i + 1);
        if (a) start = i;
        let run = 0;
        if (a) { run = 1; while (joins(i + run) && i + run < days.length) run++; }
        return (
          <td key={x} className={[isWeekend(x) ? 'we' : '', x === today ? 'today' : '', a ? 'a' : '', z ? 'z' : '', focus === x ? 'focus' : ''].filter(Boolean).join(' ') || undefined}>
            <button className={`rot-cell${c && !flight ? ' bar' : ''}${pr && !pr.conflict && !c ? ' rot-prot' : ''}`} style={c && !flight ? codeStyle(k?.color ?? null) : undefined}
              title={`${dayText(x)}${c ? ` · ${c}${k?.label ? `, ${k.label}` : ''}` : pr ? ' · Protected day off' : ''}${t ? ` · Flight ${t.kind}: ${BADGE[t.c.state].text}` : ''}`}
              onClick={() => (flight ? onTask(t!) : onDay(p, x, c))} aria-label={`${p.name}, ${dayText(x)}: ${c ?? 'nothing'}${t ? `, flight ${t.kind}: ${BADGE[t.c.state].text}` : ''}${pr && !c ? ', protected day off' : ''}`}>
              {flight ? <Plane kind={t!.kind} state={t!.c.state} /> : a ? <span className="cs-label">{c}{run >= 5 && <i>{run} days</i>}</span> : c && (i - start) % 7 === 0 && at(i + 2) === c ? <span className="cs-label again">{c}</span> : null}
              {t && !flight && <i className={`rot-dot ${t.c.state}`} aria-hidden="true" />}
            </button>
          </td>
        );
      })}
    </tr>
  );
}

const CodeTag = ({ c }: { c: Code }) => <span className="rot-code" style={codeStyle(c.color)}>{c.code}</span>;

/**
 * What Print prints (hidden on screen): the month's schedule as on the spreadsheet, the legend, every flight in and
 * home with its flights, times and confirmation, and the rest check. Landscape, colours kept (styles.css, print-rot).
 */
function PrintSheet({ data, tasks }: { data: Data; tasks: Task[] }) {
  const days: string[] = [];
  for (let x = data.first; x <= data.last; x = addDays(x, 1)) days.push(x);
  const code = new Map(data.days.map((x) => [`${x.personId}|${x.day}`, x.code]));
  const codes = new Map(data.settings.codes.map((c) => [c.code, c]));
  const people = new Map(data.people.map((p) => [p.id, p]));
  const prot = new Set(data.rest.protected.map((x) => `${x.personId}|${x.day}`));
  const travel = new Map<string, Task>();
  for (const r of data.rotations) if (r.booksFlights) for (const [kind, c] of [['in', r.flyIn], ['home', r.flyHome]] as const) if (c.state !== 'not_ours' && c.state !== 'unknown') travel.set(`${r.personId}|${c.needBy}`, { r, kind, c });
  const leg = (l: Leg) => `${l.flight} ${l.from}–${l.to} ${dayText(l.date)}${l.departs ? ` ${clock(l.departs)}` : ''}${l.arrives ? ` → ${clock(l.arrives)}` : ''}`;
  const printed = new Date().toLocaleString('en-CA', { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  return (
    <div className="rot-print" data-testid="rot-print-sheet">
      <div className="rot-print-head"><b>Pilot schedule, {monthName(data.month)}</b><span>{data.sheet?.file ? `From ${data.sheet.file}. ` : ''}Printed {printed}</span></div>
      <table className="rot-print-grid">
        <thead><tr><th className="nm" />{days.map((x) => <th key={x}>{DOW[new Date(`${x}T12:00:00Z`).getUTCDay()][0]}<br />{Number(x.slice(8))}</th>)}</tr></thead>
        <tbody>
          {(data.sheet?.groups ?? []).map((g) => [
            g.name ? <tr key={`g-${g.name}`} className="grp"><th className="nm" colSpan={days.length + 1}>{g.name}</th></tr> : null,
            ...g.people.map((id) => {
              const p = people.get(id);
              if (!p) return null;
              return (
                <tr key={`${g.name}-${id}`}>
                  <th className="nm">{p.name}{p.homeAirport ? <span className="base"> {p.homeAirport}</span> : null}{p.tags.length ? <span className="base"> · {p.tags.join(', ')}</span> : null}</th>
                  {days.map((x) => {
                    const c = code.get(`${id}|${x}`) ?? null;
                    const k = c ? codes.get(c) : undefined;
                    const t = travel.get(`${id}|${x}`);
                    const off = !c || k?.kind === 'off';
                    return (
                      <td key={x} className={!c && prot.has(`${id}|${x}`) ? 'prot' : undefined} style={c ? { background: k?.color ?? '#fff', color: inkOn(k?.color ?? null) } : undefined}>
                        {t && off ? <span className={`tv ${t.c.state}`}>{t.c.state === 'not_needed' ? 'No flight' : `✈${t.kind === 'in' ? 'In' : 'Home'}`}</span> : c ?? ''}
                        {t && !off ? <span className={`tv ${t.c.state}`}>✈</span> : null}
                      </td>
                    );
                  })}
                </tr>
              );
            }),
          ])}
        </tbody>
      </table>
      <div className="rot-print-key">
        {codeGroups(data.settings.codes).map((g) => (
          <span key={g.title}><b>{g.title}:</b> {g.codes.map((c) => <span key={c.code} className="kc"><i style={{ background: c.color ?? '#EFF0F6', color: inkOn(c.color) }}>{c.code}</i> {c.label}</span>)}</span>
        ))}
        <span><b>Marks:</b> <span className="kc"><i className="prot">&nbsp;&nbsp;&nbsp;</i> Protected day off</span> <span className="kc"><i className="tv missing">✈</i> Flight to book</span> <span className="kc"><i className="tv booked">✈</i> Booked</span> <span className="kc"><i className="tv not_needed">No flight</i> Flight not needed</span> <span className="kc"><i className="tv late">✈</i> Check</span></span>
      </div>
      <h3>Flights, {monthName(data.month)}</h3>
      {tasks.length ? (
        <table className="rot-print-list">
          <thead><tr><th>Needed by</th><th>Who</th><th>Way</th><th>Rotation</th><th>Status</th><th>Flights</th><th>Confirmation</th><th>Note</th></tr></thead>
          <tbody>
            {tasks.map((t) => {
              const b = t.c.booking;
              return (
                <tr key={`${t.r.personId}-${t.kind}-${t.r.start}`}>
                  <td>{dayText(t.c.needBy)}</td>
                  <td><b>{t.r.name}</b>{(people.get(t.r.personId)?.tags.length ?? 0) > 0 && <div className="muted">{people.get(t.r.personId)!.tags.join(', ')}</div>}</td>
                  <td>{t.kind === 'in' ? `In${t.r.homeAirport ? `: ${t.r.homeAirport} → ${data.settings.airport}` : ''}` : `Home${t.r.homeAirport ? `: ${data.settings.airport} → ${t.r.homeAirport}` : ''}`}</td>
                  <td>{t.r.codes.join(', ')} {dayText(t.r.start)}{t.r.end !== t.r.start && ` to ${dayText(t.r.end)}`}</td>
                  <td>{BADGE[t.c.state].text}</td>
                  <td>{b?.legs.length ? b.legs.map((l, i) => <div key={i}>{leg(l)}</div>) : <span className="muted">{t.c.state === 'missing' ? 'Not booked yet' : ''}</span>}</td>
                  <td>{b?.confirmation ?? ''}</td>
                  <td>{b?.note ?? ''}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      ) : <p>No flights to book this month.</p>}
      <h3>Rest check</h3>
      {data.rest.findings.length ? (
        <ul className="rot-print-rest">{data.rest.findings.map((f) => <li key={`${f.personId}-${f.from}`}><b>{f.name}</b> ({RULE[f.rule].name.toLowerCase()}): {f.says} <span className="muted">{f.ref}</span></li>)}</ul>
      ) : <p>Nothing to look at: everyone gets their days off.</p>}
      <p className="muted">Days off only, not hours flown.{data.rest.notes.length ? ` ${data.rest.notes.join(' ')}` : ''}</p>
    </div>
  );
}
