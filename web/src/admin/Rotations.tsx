// Rotations: the pilots' schedule month by month, imported from the office's spreadsheet, and the flights booked for
// each rotation. For the people the office books (medevac captains), a flight in has to land in Winnipeg by 2:00 PM
// the day before the rotation starts at 00:00, and a flight home leaves after its last day; anything not booked is
// flagged. Suggested flights come from Google Flights (server: lib/flightSearch.ts); booking is done with the travel
// agency as before. Admins only (server: lib/rotations.ts, routes/rotations.ts).
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { api } from '../api';
import { Flash, Help, Loading, Modal, useAction, useLoad } from '../ui';

type Kind = 'duty' | 'extends' | 'off' | 'other';
type RuleSet = 'medevac' | 'sked';
interface Code { code: string; label: string; kind: Kind; color: string | null; rules: RuleSet | null }
interface RestRule { days: number; window: number }
interface Settings { codes: Code[]; airport: string; arriveBy: string; lookAheadDays: number; flyGroups: string[] | null; rest: Record<RuleSet, RestRule>; reminders: Reminders }
/** Server: lib/rotationReminders.ts. people: who is reminded; null is every admin. */
interface Reminders { on: boolean; days: number[]; people: number[] | null }
/** Server: lib/rotationRest.ts. gap: too few days off around a rotation. window: too long without the days off in a row. */
interface Finding { personId: number; name: string; rule: RuleSet; kind: 'window'; from: string; to: string; day: string; title: string; fix: string; says: string; ref: string }
interface Rest { findings: Finding[]; protected: { personId: number; day: string; rule: RuleSet; conflict: boolean }[]; notes: string[] }
interface Leg { flight: string; from: string; to: string; date: string; departs: string | null; arrives: string | null }
interface Booking { id: number; personId: number; kind: 'in' | 'home'; day: string; status: 'booked' | 'not_needed'; legs: Leg[]; confirmation: string | null; note: string | null; updatedAt: string; updatedBy: string | null }
type State = 'booked' | 'late' | 'not_needed' | 'missing' | 'unknown' | 'not_ours';
interface Check { state: State; needBy: string; says: string; booking: Booking | null }
interface Rotation { personId: number; name: string; pilotId: number | null; group: string | null; homeAirport: string | null; booksFlights: boolean; start: string; end: string; codes: string[]; startsBefore: boolean; endsAfter: boolean; flyIn: Check; flyHome: Check }
interface Person { id: number; name: string; pilotId: number | null; pilotName: string | null; homeAirport: string | null; booksFlights: boolean; group: string | null; tags: string[] }
interface Data {
  month: string; months: string[]; today: string; first: string; last: string;
  sheet: { title: string | null; groups: { name: string; people: number[] }[]; file: string | null; importedAt: string; importedBy: string | null } | null;
  settings: Settings; searchReady: boolean; people: Person[]; days: { personId: number; day: string; code: string }[];
  rotations: Rotation[]; strays: (Booking & { name: string })[]; pilots: { id: number; name: string }[]; rest: Rest;
  staff: { id: number; name: string; email: string }[]; reminded: { id: number; name: string }[];
}
interface Task { r: Rotation; kind: 'in' | 'home'; c: Check }

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const addDays = (d: string, n: number) => { const x = new Date(`${d}T12:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const dayText = (d: string) => { const x = new Date(`${d}T12:00:00Z`); return `${DOW[x.getUTCDay()]} ${MONTHS[x.getUTCMonth()].slice(0, 3)} ${x.getUTCDate()}`; };
const monthName = (m: string) => `${MONTHS[Number(m.slice(5)) - 1]} ${m.slice(0, 4)}`;
const nextMonth = (m: string) => { const [y, n] = m.split('-').map(Number); return n === 12 ? `${y + 1}-01` : `${y}-${String(n + 1).padStart(2, '0')}`; };
const prevMonth = (m: string) => { const [y, n] = m.split('-').map(Number); return n === 1 ? `${y - 1}-12` : `${y}-${String(n - 1).padStart(2, '0')}`; };
const clock = (t: string | null) => { if (!t) return ''; const [h, m] = t.split(':').map(Number); return `${((h + 11) % 12) + 1}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`; };
const hours = (min: number | null) => (min == null ? '' : `${Math.floor(min / 60)}h ${String(min % 60).padStart(2, '0')}m`);
const googleFlights = (from: string, to: string, date: string) => `https://www.google.com/travel/flights?q=${encodeURIComponent(`one way flights from ${from} to ${to} on ${date}`)}`;
/** Black or white text, whichever reads on the code's colour. */
const inkOn = (hex: string | null) => { if (!hex) return 'var(--ink)'; const n = parseInt(hex.slice(1), 16); return ((n >> 16) * 299 + ((n >> 8) & 255) * 587 + (n & 255) * 114) / 1000 > 140 ? '#121A24' : '#fff'; };

const RULE: Record<RuleSet, { name: string; ref: string }> = { medevac: { name: 'Medevac', ref: 'CARs 700.119' }, sked: { name: 'Sked / charter', ref: 'CARs 700.29' } };
/** The codes in the order of the key: rotations by their rules, then what joins a rotation, days off, the rest. */
function codeGroups(codes: Code[]): { title: string; codes: Code[] }[] {
  const all = codes.filter((c) => c.code);
  return [
    { title: 'Medevac rotations', codes: all.filter((c) => c.kind === 'duty' && c.rules !== 'sked') },
    { title: 'Sked and charter rotations', codes: all.filter((c) => c.kind === 'duty' && c.rules === 'sked') },
    { title: 'Standby, extra days, training', codes: all.filter((c) => c.kind === 'extends') },
    { title: 'Days off', codes: all.filter((c) => c.kind === 'off') },
    { title: 'Other work', codes: all.filter((c) => c.kind === 'other') },
  ].filter((g) => g.codes.length);
}

/** The office's own tags on a person (Air Canada only...), to remember when booking. */
function Tags({ tags }: { tags?: string[] }) {
  if (!tags?.length) return null;
  return <span className="rot-tags">{tags.map((t) => <span key={t} className="rot-tag">{t}</span>)}</span>;
}

const BADGE: Record<State, { text: string; cls: string }> = {
  missing: { text: 'Needs booking', cls: 'b-missing' },
  late: { text: 'Check', cls: 'b-due30' },
  booked: { text: 'Booked', cls: 'b-current' },
  not_needed: { text: 'Not needed', cls: 'b-na' },
  unknown: { text: 'Other month', cls: 'b-na' },
  not_ours: { text: 'Not ours', cls: 'b-na' },
};

export function Rotations() {
  const [month, setMonth] = useState<string | null>(null);
  const d = useLoad(() => api.get<Data>(`/rotations${month ? `?month=${month}` : ''}`), [month]);
  const [view, setView] = useState<'flights' | 'schedule' | 'rest'>('flights');
  const [focus, setFocus] = useState<{ personId: number; day: string } | null>(null);
  const [filter, setFilter] = useState<'todo' | 'booked' | 'all'>('todo');
  const [open, setOpen] = useState<Task | null>(null);
  const [modal, setModal] = useState<'import' | 'settings' | 'itinerary' | 'flyin' | 'addperson' | 'onboard' | null>(null);
  const [personOpen, setPersonOpen] = useState<Person | null>(null);
  const [dayOpen, setDayOpen] = useState<{ person: Person; day: string; code: string | null } | null>(null);
  const [flash, setFlash] = useState<string | null>(null);
  const { err, run } = useAction();

  const data = d.data;
  // People on this month's schedule who aren't in PTR yet (Add to PTR as pilots).
  const notInPtr = useMemo(() => {
    if (!data?.sheet) return 0;
    const ids = new Set([...data.sheet.groups.flatMap((g) => g.people), ...data.days.map((x) => x.personId)]);
    return data.people.filter((p) => ids.has(p.id) && p.pilotId == null).length;
  }, [data]);
  const tasks = useMemo(() => {
    if (!data) return [];
    const out: Task[] = [];
    for (const r of data.rotations) {
      if (!r.booksFlights) continue;
      for (const [kind, c] of [['in', r.flyIn], ['home', r.flyHome]] as const) {
        if (c.needBy < data.first || c.needBy > data.last || c.state === 'not_ours') continue;
        out.push({ r, kind, c });
      }
    }
    return out.sort((a, b) => a.c.needBy.localeCompare(b.c.needBy) || a.r.name.localeCompare(b.r.name));
  }, [data]);
  const todo = tasks.filter((t) => t.c.state === 'missing' || t.c.state === 'late');
  const shown = filter === 'todo' ? todo : filter === 'booked' ? tasks.filter((t) => t.c.state === 'booked' || t.c.state === 'not_needed') : tasks;

  /** Prints the month on its own: the schedule, the legend, every flight with its details, and the rest check. */
  function printSchedule() {
    document.body.classList.add('print-rot');
    const after = () => { document.body.classList.remove('print-rot'); window.removeEventListener('afterprint', after); };
    window.addEventListener('afterprint', after);
    window.print();
  }
  function done(msg: string) { setFlash(msg); setOpen(null); setModal(null); setPersonOpen(null); setDayOpen(null); d.reload(); }
  if (!data) return <><h1>Rotations</h1><Loading error={d.error} /></>;
  const m = data.month;

  return (
    <>
      <div className="row between">
        <div className="row" style={{ gap: 8 }}><h1>Rotations</h1><Help label="About rotations">
          Import each month's pilots' schedule. Every rotation of the people you fly in (Crew travel) needs a flight in that lands in {data.settings.airport} by {clock(data.settings.arriveBy)} the day before it starts at 00:00, and a flight home after its last day. Tap one to see suggested flights and note what you booked. Anything not booked shows as Needs booking, here and on the dashboard. Rest check looks at the days off around each rotation: {data.settings.rest.medevac.days} for medevac, {data.settings.rest.sked.days} for sked and charter.
        </Help></div>
        <div className="row" style={{ gap: 8 }}>
          <button className="btn" onClick={() => setModal('settings')} data-testid="rot-settings">Settings</button>
          {data.sheet && <button className="btn" onClick={printSchedule} data-testid="rot-print">Print</button>}
          {data.sheet && <button className="btn" onClick={() => setModal('flyin')} data-testid="rot-flyin">Crew travel</button>}
          {data.sheet && notInPtr > 0 && <button className="btn" onClick={() => setModal('onboard')} data-testid="rot-onboard">Add to PTR as pilots ({notInPtr})</button>}
          {data.months.length > 0 && <button className="btn" onClick={() => setModal('itinerary')} data-testid="rot-itinerary">Upload itinerary</button>}
          <button className="btn primary" onClick={() => setModal('import')} data-testid="rot-import">Import schedule</button>
        </div>
      </div>
      <Flash msg={flash} onClose={() => setFlash(null)} />
      {err && <div className="flash err">{err}</div>}
      {!data.months.length ? (
        <section className="card col" data-testid="rot-empty">
          <h2>Start with this month's schedule</h2>
          <p className="muted small" style={{ margin: 0 }}>Choose the schedule spreadsheet (one row per pilot, one column per day). You'll see who and what it found before anything is saved.</p>
          <div><button className="btn primary" onClick={() => setModal('import')}>Import schedule</button></div>
        </section>
      ) : (
        <>
          <div className="row rot-bar">
            <div className="row" style={{ gap: 6 }}>
              <button className="btn small" aria-label="Previous month" onClick={() => setMonth(prevMonth(m))}>‹</button>
              <b className="rot-month">{monthName(m)}</b>
              <button className="btn small" aria-label="Next month" onClick={() => setMonth(nextMonth(m))}>›</button>
            </div>
            <div className="seg" role="group" aria-label="View">
              <button aria-pressed={view === 'flights'} onClick={() => setView('flights')}>Flights</button>
              <button aria-pressed={view === 'schedule'} onClick={() => setView('schedule')}>Schedule</button>
              <button aria-pressed={view === 'rest'} onClick={() => setView('rest')} data-testid="rot-rest-tab">Rest check{data.rest.findings.length > 0 && <b className="rot-count">{data.rest.findings.length}</b>}</button>
            </div>
            {data.sheet && <span className="small muted rot-src">From {data.sheet.file ?? 'the schedule'}, {new Date(data.sheet.importedAt).toLocaleDateString('en-CA', { month: 'short', day: 'numeric' })}</span>}
          </div>
          {!data.sheet && <div className="flash warn">{monthName(m)} isn't imported yet. <button className="btn small" onClick={() => setModal('import')}>Import it</button> <button className="btn small" data-testid="rot-start-month" onClick={async () => { if (await run(() => api.post('/rotations/months', { month: m }))) { setView('schedule'); done(`${monthName(m)} started with last month's people. Tap a day to fill it in.`); } }}>Start it by hand</button></div>}
          {data.strays.length > 0 && (
            <section className="card col" style={{ borderLeft: '4px solid var(--warn)', gap: 8 }} data-testid="rot-strays">
              <b>{data.strays.length === 1 ? 'A booking no longer matches the schedule' : `${data.strays.length} bookings no longer match the schedule`}</b>
              <span className="small muted">The rotation moved after it was booked. Change the flight with the travel agency if needed, then book it again on the new rotation and remove the old note here.</span>
              {data.strays.map((s) => (
                <div key={s.id} className="row small" style={{ gap: 8 }}>
                  <span className="grow"><b>{s.name}</b>: flight {s.kind === 'in' ? 'in' : 'home'} for the rotation {s.kind === 'in' ? 'starting' : 'ending'} {dayText(s.day)}{s.legs[0] ? ` (${s.legs.map((l) => l.flight).filter(Boolean).join(' + ')}${s.confirmation ? `, ${s.confirmation}` : ''})` : ''}</span>
                  <button className="btn small danger" onClick={async () => { if (await run(() => api.del(`/rotations/bookings/${s.id}`))) done('Removed.'); }}>Remove</button>
                </div>
              ))}
            </section>
          )}
          {view === 'flights' ? (
            <>
              <div className="chips" role="group" aria-label="Show">
                <button className={`chip ${filter === 'todo' ? 'on' : ''}`} aria-pressed={filter === 'todo'} onClick={() => setFilter('todo')} data-testid="rot-todo">To book <b>{todo.length}</b></button>
                <button className={`chip ${filter === 'booked' ? 'on' : ''}`} aria-pressed={filter === 'booked'} onClick={() => setFilter('booked')}>Booked <b>{tasks.length - todo.length - tasks.filter((t) => t.c.state === 'unknown').length}</b></button>
                <button className={`chip ${filter === 'all' ? 'on' : ''}`} aria-pressed={filter === 'all'} onClick={() => setFilter('all')}>All <b>{tasks.length}</b></button>
              </div>
              {!shown.length ? (
                <section className="card"><p className="muted small" style={{ margin: 0 }}>{filter === 'todo' ? `Nothing left to book in ${monthName(m)}.` : 'Nothing here.'}</p></section>
              ) : (
                <section className="card rot-list">
                  {shown.map((t, i) => {
                    const newDay = i === 0 || shown[i - 1].c.needBy !== t.c.needBy;
                    const isToday = t.c.needBy === data.today;
                    return (
                      <div key={`${t.r.personId}-${t.kind}-${t.r.start}`}>
                        {newDay && <div className={`rot-day${isToday ? ' today' : ''}`}>{dayText(t.c.needBy)}{isToday ? ' · today' : t.c.needBy < data.today ? ' · past' : ''}</div>}
                        <button className="rot-row" onClick={() => setOpen(t)} data-testid="rot-row">
                          <span className="rot-dir" aria-hidden="true">{t.kind === 'in' ? '↘' : '↗'}</span>
                          <span className="grow">
                            <b>{t.r.name}</b>{t.r.homeAirport && <span className="rot-base">{t.r.homeAirport}</span>}<Tags tags={data.people.find((p) => p.id === t.r.personId)?.tags} /> <span className="small muted">{t.kind === 'in' ? 'in' : 'home'}{t.r.homeAirport ? ` · ${t.kind === 'in' ? `${t.r.homeAirport} → ${data.settings.airport}` : `${data.settings.airport} → ${t.r.homeAirport}`}` : ''}</span>
                            <span className="small muted rot-says">{t.c.says}</span>
                          </span>
                          <CodeChips codes={t.r.codes} all={data.settings.codes} />
                          <span className={`badge ${BADGE[t.c.state].cls}`}>{BADGE[t.c.state].text}</span>
                          <span className="chev" aria-hidden="true">›</span>
                        </button>
                      </div>
                    );
                  })}
                </section>
              )}
            </>
          ) : view === 'rest' ? (
            <RestCheck data={data} onShow={(f) => { setMonth(f.day.slice(0, 7)); setFocus({ personId: f.personId, day: f.day }); setView('schedule'); }} />
          ) : (
            <>
              {data.sheet && <div className="row" style={{ gap: 8 }}><button className="btn small" onClick={() => setModal('addperson')} data-testid="rot-add-person">+ Add person</button><span className="small muted">Tap a day to change it, or fill several days at once.</span>
                {data.rest.findings.length > 0 && <button className="btn small danger" style={{ marginLeft: 'auto' }} onClick={() => setView('rest')}>{data.rest.findings.length} rest {data.rest.findings.length === 1 ? 'problem' : 'problems'}</button>}</div>}
              <Grid data={data} focus={focus} onPerson={setPersonOpen} onDay={(person, day, code) => setDayOpen({ person, day, code })} onTask={setOpen} />
            </>
          )}
        </>
      )}
      {data.sheet && <PrintSheet data={data} tasks={tasks} />}
      {open && <BookingForm data={data} task={open} onClose={() => setOpen(null)} onSaved={done}
        onDay={() => { const person = data.people.find((p) => p.id === open.r.personId); const day = open.c.needBy; if (person && day >= data.first && day <= data.last) { setOpen(null); setView('schedule'); setDayOpen({ person, day, code: data.days.find((x) => x.personId === person.id && x.day === day)?.code ?? null }); } }} />}
      {modal === 'import' && <ImportForm onClose={() => setModal(null)} onDone={(msg, mo) => { setMonth(mo); done(msg); }} />}
      {modal === 'itinerary' && <ItineraryForm data={data} onClose={() => setModal(null)} onSaved={done} />}
      {modal === 'flyin' && <FlyInForm data={data} onClose={() => setModal(null)} onSaved={done} />}
      {modal === 'addperson' && <AddPersonForm data={data} onClose={() => setModal(null)} onSaved={done} />}
      {modal === 'onboard' && <OnboardForm month={data.month} onClose={() => setModal(null)} onSaved={done} />}
      {modal === 'settings' && <SettingsForm data={data} onClose={() => setModal(null)} onSaved={done} />}
      {personOpen && <PersonForm data={data} person={personOpen} onClose={() => setPersonOpen(null)} onSaved={done} />}
      {dayOpen && <DayForm data={data} {...dayOpen} onClose={() => setDayOpen(null)} onSaved={done} />}
    </>
  );
}

function CodeChips({ codes, all }: { codes: string[]; all: Code[] }) {
  const main = codes.filter((c) => all.find((x) => x.code === c)?.kind !== 'extends');
  return <span className="rot-codes">{(main.length ? main : codes).map((c) => { const k = all.find((x) => x.code === c); return <span key={c} className="rot-code" style={{ background: k?.color ?? '#EEF0F3', color: inkOn(k?.color ?? null) }}>{c}</span>; })}</span>;
}

/** What the rest check found in the month, person by person: each problem is one line (what, and the fix) with a
 *  strip of the person's month beside it. Tap a problem for the whole explanation and to see it on the schedule. */
function RestCheck({ data, onShow }: { data: Data; onShow: (f: Finding) => void }) {
  const { medevac, sked } = data.settings.rest;
  const { findings, notes } = data.rest;
  const [open, setOpen] = useState<string | null>(null);
  const days: string[] = [];
  for (let x = data.first; x <= data.last; x = addDays(x, 1)) days.push(x);
  const off = new Set(data.settings.codes.filter((c) => c.kind === 'off').map((c) => c.code.toUpperCase()));
  const work = new Set(data.days.filter((d) => !off.has(d.code.toUpperCase())).map((d) => `${d.personId}|${d.day}`));
  // People in the order of the schedule, each with their problems.
  const order = new Map(data.people.map((p, i) => [p.id, i]));
  const groups = [...new Set(findings.map((f) => f.personId))].sort((x, y) => (order.get(x) ?? 1e9) - (order.get(y) ?? 1e9)).map((id) => findings.filter((f) => f.personId === id));
  /** The days a problem is about: the work past the most allowed. */
  const marked = (f: Finding, day: string) => day >= f.day && day <= f.to && work.has(`${f.personId}|${day}`);
  const when = (f: Finding) => (f.from >= f.to ? dayText(f.from) : `${dayText(f.from)} to ${dayText(f.to)}`);
  return (
    <>
      <section className="card rest-top" data-testid="rot-rest">
        <div className="row" style={{ gap: 8 }}>
          <b>{findings.length ? `${findings.length} to look at in ${monthName(data.month)}` : `Nothing to look at in ${monthName(data.month)}: everyone gets their days off.`}</b>
          {groups.length > 0 && <span className="small muted">{groups.length} {groups.length === 1 ? 'person' : 'people'}</span>}
          <Help label="About the rest check">
            <p style={{ margin: 0 }}>Pilots must get a run of days off every so often, so they are rested. Training counts as work, simulator included.</p>
            <p><b>Medevac</b> ({RULE.medevac.ref}): no more than {medevac.window - medevac.days} days without {medevac.days} days off in a row.</p>
            <p><b>Sked and charter</b> ({RULE.sked.ref}): no more than {sked.window - sked.days} days without {sked.days} days off in a row.</p>
            <p>The grey protected days around each rotation are the office's planning, not a CARs rule of their own: training or travel on them is fine as long as the runs of work stay short enough.</p>
            <p>Change these numbers in Settings.</p>
            <p style={{ marginBottom: 0 }}>This checks days off only. Flight time, the length of each duty day and the rest after it are counted in hours, which a day-by-day schedule doesn't show: check those where the flying is logged.</p>
          </Help>
        </div>
        <span className="small muted">Days off only, not hours flown. {notes.join(' ')}</span>
      </section>
      {groups.length > 0 && (
        <section className="card rot-list rest-list">
          <div className="rest-head rest-axis" aria-hidden="true">
            <span className="grow tiny muted">Tap a problem for the full explanation.</span>
            <span className="rest-strip">{days.map((d) => { const n = Number(d.slice(8)); return <i key={d}>{n % 7 === 1 ? n : ''}</i>; })}</span>
          </div>
          {groups.map((list) => (
            <div key={list[0].personId} className="rest-person" data-testid="rot-rest-person">
              <div className="rest-head">
                <span className="grow rest-name"><b>{list[0].name}</b>{[...new Set(list.map((f) => f.rule))].map((r) => <span key={r} className="badge b-na">{RULE[r].name}</span>)}{list.length > 1 && <span className="tiny muted">{list.length} problems</span>}</span>
                <span className="rest-strip" aria-hidden="true">{days.map((d) => <i key={d} className={`${work.has(`${list[0].personId}|${d}`) ? 'w' : 'o'}${list.some((f) => marked(f, d)) ? ' bad' : ''}`} />)}</span>
              </div>
              {list.map((f) => {
                const k = `${f.personId}|${f.kind}|${f.from}`;
                return (
                  <div key={k}>
                    <button className="rest-item" aria-expanded={open === k} onClick={() => setOpen(open === k ? null : k)} data-testid="rot-finding">
                      <span className="rot-dir rot-warn" aria-hidden="true">!</span>
                      <span className="grow"><b>{f.title}</b> <span className="muted rest-when">{when(f)}</span></span>
                      <span className="rest-fix"><b>Fix:</b> {f.fix}</span>
                      <span className="chev" aria-hidden="true">{open === k ? '⌃' : '⌄'}</span>
                    </button>
                    {open === k && (
                      <div className="rest-more" data-testid="rot-finding-more">
                        <p>{f.says}</p>
                        <div className="row" style={{ gap: 12 }}><button className="btn small" onClick={() => onShow(f)}>Show on the schedule</button><span className="tiny muted">Rule: {f.ref}</span></div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          ))}
          <div className="rest-legend tiny muted" aria-hidden="true"><span><i className="w" /> Work</span><span><i className="o" /> Day off</span><span><i className="o bad" /> Break too short</span><span><i className="w bad" /> Past the most days allowed</span></div>
        </section>
      )}
    </>
  );
}

/** The month as the spreadsheet shows it, with a plane on each travel day: green booked, red to book. The days off
 *  before and after each rotation are hatched grey; work on one of them is outlined red. */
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
          <span key={g.title}><b>{g.title}:</b> {g.codes.map((c) => <span key={c.code} className="kc"><i style={{ background: c.color ?? '#EEF0F3', color: inkOn(c.color) }}>{c.code}</i> {c.label}</span>)}</span>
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
                  <td>{t.r.codes.join(', ')} {dayText(t.r.start)} to {dayText(t.r.end)}</td>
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

function Grid({ data, focus, onPerson, onDay, onTask }: { data: Data; focus: { personId: number; day: string } | null; onPerson: (p: Person) => void; onDay: (p: Person, day: string, code: string | null) => void; onTask: (t: Task) => void }) {
  const days: string[] = [];
  for (let x = data.first; x <= data.last; x = addDays(x, 1)) days.push(x);
  const code = new Map(data.days.map((x) => [`${x.personId}|${x.day}`, x.code]));
  const codes = new Map(data.settings.codes.map((c) => [c.code, c]));
  const people = new Map(data.people.map((p) => [p.id, p]));
  const travel = new Map<string, Task>();
  for (const r of data.rotations) if (r.booksFlights) for (const [kind, c] of [['in', r.flyIn], ['home', r.flyHome]] as const) if (c.state !== 'not_ours' && c.state !== 'unknown') travel.set(`${r.personId}|${c.needBy}`, { r, kind, c });
  const groups = data.sheet?.groups ?? [];
  const prot = new Map(data.rest.protected.map((x) => [`${x.personId}|${x.day}`, x]));
  const flagged = new Set(data.rest.findings.map((f) => f.personId));
  useEffect(() => { if (focus) document.querySelector('.rot-grid td.focus')?.scrollIntoView({ block: 'center', inline: 'center' }); }, [focus, data.month]);
  return (
    <section className="card rot-grid-card">
      <div className="rot-grid-wrap">
        <table className="rot-grid">
          <thead>
            <tr><th className="rot-name" />{days.map((x) => <th key={x} className={x === data.today ? 'today' : ''}>{DOW[new Date(`${x}T12:00:00Z`).getUTCDay()][0]}<br />{Number(x.slice(8))}</th>)}</tr>
          </thead>
          <tbody>
            {groups.map((g) => [
              g.name ? <tr key={`g-${g.name}`} className="rot-group"><th className="rot-name" colSpan={1}>{g.name}</th><td colSpan={days.length} /></tr> : null,
              ...g.people.map((id) => {
                const p = people.get(id);
                if (!p) return null;
                return (
                  <tr key={`${g.name}-${id}`} className={focus?.personId === id ? 'focus' : undefined}>
                    <th className="rot-name">{flagged.has(id) && <span className="rot-flag" title="Rest check: see the days outlined in red" aria-label="Rest problem">!</span>}<button className="btn link" onClick={() => onPerson(p)}>{p.name}</button>{p.booksFlights && <span title="The office books this person's flights" aria-label="Flights booked by the office"> ✈</span>}{p.homeAirport && <span className="rot-base" title={`Flies from ${p.homeAirport}`}>{p.homeAirport}</span>}<Tags tags={p.tags} /></th>
                    {days.map((x) => {
                      const c = code.get(`${id}|${x}`) ?? null;
                      const k = c ? codes.get(c) : undefined;
                      const t = travel.get(`${id}|${x}`);
                      const pr = prot.get(`${id}|${x}`);
                      // A day off (or nothing) with a flight on it shows the flight; work with a flight keeps its code.
                      const off = !c || k?.kind === 'off';
                      return (
                        <td key={x} className={[x === data.today ? 'today' : '', focus?.personId === id && focus.day === x ? 'focus' : ''].filter(Boolean).join(' ') || undefined}>
                          <button className={`rot-cell${pr && !pr.conflict && !c ? ' rot-prot' : ''}`} style={c ? { background: k?.color ?? '#fff', color: inkOn(k?.color ?? null) } : undefined}
                            title={pr && !c ? 'Protected day off' : undefined}
                            onClick={() => (t && off ? onTask(t) : onDay(p, x, c))} aria-label={`${p.name}, ${dayText(x)}: ${c ?? 'nothing'}${t ? `, flight ${t.kind}: ${BADGE[t.c.state].text}` : ''}${pr && !c ? ', protected day off' : ''}`}>
                            {t && off ? '' : c ?? ''}{t && (off
                              ? <span className={`rot-travel ${t.c.state}`} aria-hidden="true">{t.c.state === 'not_needed' ? <>No<br />flight</> : <>✈<br />{t.kind === 'in' ? 'In' : 'Home'}</>}</span>
                              : <i className={`rot-plane ${t.c.state}`} aria-hidden="true">✈</i>)}
                          </button>
                        </td>
                      );
                    })}
                  </tr>
                );
              }),
            ])}
          </tbody>
        </table>
      </div>
      <details className="rot-key-box">
      <summary className="small" data-testid="rot-key-open">Legend: what the codes and marks mean</summary>
      <div className="rot-key small" data-testid="rot-key">
        {codeGroups(data.settings.codes).map((g) => (
          <div key={g.title} className="rot-key-row"><b>{g.title}</b>{g.codes.map((c) => <span key={c.code}><span className="rot-code" style={{ background: c.color ?? '#EEF0F3', color: inkOn(c.color) }}>{c.code}</span> {c.label}</span>)}</div>
        ))}
        <div className="rot-key-row"><b>Marks</b>
          <span><span className="rot-code rot-prot">&nbsp;&nbsp;&nbsp;</span> Protected day off ({data.settings.rest.medevac.days} around a medevac rotation, {data.settings.rest.sked.days} around sked)</span>
          <span><span className="rot-travel missing key">✈ In</span> Flight in to book</span><span><span className="rot-travel missing key">✈ Home</span> Flight home to book</span><span><span className="rot-travel booked key">✈</span> Booked</span><span><span className="rot-travel not_needed key">No flight</span> Flight not needed</span><span><span className="rot-travel late key">✈</span> Check</span>
        </div>
      </div>
      </details>
    </section>
  );
}

function BookingForm({ data, task, onClose, onSaved, onDay }: { data: Data; task: Task; onClose: () => void; onSaved: (m: string) => void; onDay: () => void }) {
  const { r, kind, c } = task;
  const s = data.settings;
  const existing = c.booking;
  const [home, setHome] = useState(r.homeAirport ?? '');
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
  const setLeg = (i: number, p: Partial<Leg>) => setLegs(legs.map((l, j) => (j === i ? { ...l, ...p } : l)));
  const valid = /^[A-Z]{3}$/.test(home);

  async function saveHome() {
    if (home === (r.homeAirport ?? '') || (home && !valid)) return;
    await run(() => api.patch(`/rotations/people/${r.personId}`, { homeAirport: home }));
  }
  async function suggest() {
    await saveHome();
    const x = await run(() => api.get<{ options: Option[]; cached: boolean }>(`/rotations/suggest?personId=${r.personId}&kind=${kind}&day=${kind === 'in' ? r.start : r.end}&from=${home}`));
    if (x) setFound(x);
  }
  /** Fills a flight in from its number and day (one flight search): the times, and the connecting flight with it. */
  async function fill(i: number) {
    // An airport left blank is the person's own (typed above after the flight was added).
    const l = { ...legs[i], from: legs[i].from || home, to: legs[i].to || home };
    await saveHome();
    const x = await run(() => api.get<{ legs: Option['legs'] }>(`/rotations/flight?flight=${encodeURIComponent(l.flight)}&date=${l.date}&from=${l.from}&to=${l.to}`));
    if (x) setLegs([...legs.slice(0, i), ...x.legs.map((f) => ({ flight: f.flight, from: f.from, to: f.to, date: f.date, departs: f.departs, arrives: f.arrives })), ...legs.slice(i + 1)]);
  }
  async function save() {
    await saveHome();
    const body = { personId: r.personId, kind, day: kind === 'in' ? r.start : r.end, status, legs: status === 'booked' ? legs.map((l) => ({ ...l, departs: l.departs || null, arrives: l.arrives || null })) : [], confirmation, note };
    if (await run(() => api.put('/rotations/bookings', body))) onSaved(`Saved: ${r.name}, flight ${kind === 'in' ? 'in' : 'home'}.`);
  }
  async function remove() {
    if (existing && await run(() => api.del(`/rotations/bookings/${existing.id}`))) onSaved(`Removed: ${r.name}, flight ${kind === 'in' ? 'in' : 'home'}.`);
  }
  return (
    <Modal title={`Flight ${kind === 'in' ? 'in' : 'home'}: ${r.name}`} onClose={onClose} wide>
      <div className="col">
        <div className="small rot-need">
          <CodeChips codes={r.codes} all={s.codes} /> {kind === 'in'
            ? <>Rotation starts <b>{dayText(r.start)} at 00:00</b>. Land in {s.airport} by <b>{clock(s.arriveBy)} {dayText(day)}</b>.</>
            : <>Rotation ends <b>{dayText(r.end)}</b>. Fly home <b>{dayText(day)}</b> or after.</>}
        </div>
        {tags.length > 0 && <div className="row small" style={{ gap: 6 }} data-testid="rot-booking-tags"><b>Remember:</b><Tags tags={tags} /></div>}
        {c.state !== 'missing' && <div className={`flash ${c.state === 'late' ? 'warn' : 'ok'}`} style={{ padding: '8px 12px' }}>{c.says}</div>}
        {err && <div className="flash err">{err}</div>}
        <div className="row" style={{ gap: 8, alignItems: 'flex-end' }}>
          <label className="field" style={{ width: 120 }}><span>Flies {kind === 'in' ? 'from' : 'home to'}</span>
            <input value={home} maxLength={3} placeholder="YYZ" onChange={(e) => setHome(e.target.value.toUpperCase())} onBlur={saveHome} aria-invalid={!!home && !valid} data-testid="rot-home" /></label>
          {data.searchReady && <button className="btn" disabled={busy || !valid} onClick={suggest} data-testid="rot-suggest">Suggest flights</button>}
          <a className={`btn${valid ? '' : ' disabled'}`} href={valid ? googleFlights(from, to, day) : undefined} target="_blank" rel="noreferrer" aria-disabled={!valid}>Find flights ↗</a>
        </div>
        {!valid && <span className="small muted">Add the airport {r.name} flies {kind === 'in' ? 'from' : 'home to'} (3 letters) to search.</span>}
        {found && <Suggestions options={found.options} kind={kind} onUse={(o) => { setStatus('booked'); setLegs(o.legs.map((l) => ({ flight: l.flight, from: l.from, to: l.to, date: l.date, departs: l.departs, arrives: l.arrives }))); setFound(null); }} />}
        <div><div className="seg" role="group" aria-label="Booking">
          <button aria-pressed={status === 'booked'} onClick={() => setStatus('booked')}>Booked</button>
          <button aria-pressed={status === 'not_needed'} onClick={() => setStatus('not_needed')}>Not needed</button>
        </div></div>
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
            {data.searchReady && <span className="tiny muted">Type the flight number and its day, then Fill in: the times (and a connecting flight) come from Google Flights.</span>}
            {legs.length < 4 && <div><button className="btn small" onClick={() => setLegs([...legs, { ...blank(), from: legs.at(-1)?.to ?? '', date: legs.at(-1)?.date ?? day }])}>+ Connecting flight</button></div>}
            <label className="field" style={{ maxWidth: 220 }}><span>Booking reference</span><input value={confirmation} onChange={(e) => setConfirmation(e.target.value.toUpperCase())} placeholder="From the travel agency" /></label>
          </div>
        )}
        <label className="field"><span>{status === 'not_needed' ? 'Why' : 'Note'} <span className="hint">(optional)</span></span><input value={note} onChange={(e) => setNote(e.target.value)} placeholder={status === 'not_needed' ? 'Driving in, already in Winnipeg…' : ''} /></label>
        <div className="row">
          <button className="btn primary" disabled={busy} onClick={save} data-testid="rot-save">Save</button>
          <button className="btn" onClick={onClose}>Cancel</button>
          {day >= data.first && day <= data.last && <button className="btn" onClick={onDay} data-testid="rot-edit-day">{kind === 'home' ? 'Add extra days (EXT) or change this day' : 'Change this day on the schedule'}</button>}
          {existing && <button className="btn danger" style={{ marginLeft: 'auto' }} disabled={busy} onClick={remove}>Remove</button>}
        </div>
        {existing?.updatedBy && <span className="tiny muted">Last saved by {existing.updatedBy}, {new Date(existing.updatedAt).toLocaleString('en-CA', { dateStyle: 'medium', timeStyle: 'short' })}</span>}
      </div>
    </Modal>
  );
}

interface Option { legs: { airline: string; flight: string; from: string; to: string; date: string; departs: string; arrives: string; arrivesDate: string }[]; minutes: number | null; price: number | null; stops: number }

function Suggestions({ options, kind, onUse }: { options: Option[]; kind: 'in' | 'home'; onUse: (o: Option) => void }) {
  if (!options.length) return <div className="flash warn" style={{ padding: '8px 12px' }}>No flights found{kind === 'in' ? ' that land in time' : ''}. Try Find flights, or a day earlier.</div>;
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
      <span className="tiny muted">From Google Flights. Prices are a guide; book with the travel agency.</span>
    </div>
  );
}

interface Preview { token: string; month: string; title: string | null; groups: string[]; people: { name: string; group: string | null; days: number; pilotId: number | null; how: 'linked' | 'same' | 'guess' | 'none'; booksFlights: boolean; homeAirport: string | null; sameAs: string | null; isNew: boolean }[]; newCodes: string[]; warnings: string[]; replaces: { importedAt: string; file: string } | null; pilots: { id: number; name: string }[] }

function ImportForm({ onClose, onDone }: { onClose: () => void; onDone: (msg: string, month: string) => void }) {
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
    if (r) onDone(`Imported ${monthName(r.month)}: ${r.people} people.`, r.month);
  }
  return (
    <Modal title="Import schedule" onClose={onClose} wide>
      <div className="col">
        {err && <div className="flash err">{err}</div>}
        {!p ? (
          <label className="field"><span>Schedule spreadsheet (.xlsx)</span><input type="file" accept=".xlsx" disabled={busy} onChange={(e) => e.target.files?.[0] && upload(e.target.files[0])} data-testid="rot-file" />
            <span className="hint">One row per pilot and a column per day, like the monthly Pilots Schedule. Importing a month again replaces its days; flights already booked are kept.</span></label>
        ) : (
          <>
            <div><b>{p.title ?? monthName(p.month)}</b> <span className="small muted">· {p.people.length} people{p.replaces ? ` · replaces the one imported ${new Date(p.replaces.importedAt).toLocaleDateString('en-CA', { month: 'short', day: 'numeric' })}` : ''}</span></div>
            {p.warnings.length > 0 && <div className="flash warn"><ul style={{ margin: 0 }}>{p.warnings.map((w) => <li key={w}>{w}</li>)}</ul></div>}
            {p.newCodes.length > 0 && <div className="flash warn">New codes: {p.newCodes.join(', ')}. They'll be added as "not a rotation"; say what they mean in Settings.</div>}
            <table className="list">
              <thead><tr><th>On the schedule</th><th>Person in PTR</th><th>Remembered</th><th>Days</th></tr></thead>
              <tbody>
                {p.groups.map((g) => [
                  <tr key={g}><td colSpan={4} className="small" style={{ fontWeight: 600, background: 'var(--soft)' }}>{g}{p.people.some((x) => x.group === g && x.booksFlights) ? ' · ✈ flights booked by the office' : ''}</td></tr>,
                  ...p.people.filter((x) => x.group === g).map((x) => (
                    <tr key={x.name}>
                      <td>{x.name}</td>
                      <td><select className={x.how === 'guess' && links[x.name] === x.pilotId ? 'suggested guess' : ''} value={links[x.name] ?? ''} onChange={(e) => setLinks({ ...links, [x.name]: e.target.value ? Number(e.target.value) : null })} aria-label={`Person in PTR for ${x.name}`}>
                        <option value="">Not in PTR</option>
                        {p.pilots.map((pl) => <option key={pl.id} value={pl.id}>{pl.name}</option>)}
                      </select>{x.how === 'guess' && links[x.name] === x.pilotId && <span className="tiny muted"> best guess</span>}</td>
                      <td className="small">{x.isNew ? <span className="muted">New</span> : <>{x.booksFlights ? '✈ Fly in' : <span className="muted">Not flown in</span>}{x.homeAirport && <> <span className="rot-base">{x.homeAirport}</span></>}{x.sameAs && <span className="tiny muted"> was “{x.sameAs}”</span>}</>}</td>
                      <td className="small muted">{x.days || '—'}</td>
                    </tr>
                  )),
                ])}
              </tbody>
            </table>
            <div className="row"><button className="btn primary" disabled={busy} onClick={apply} data-testid="rot-apply">Import {monthName(p.month)}</button><button className="btn" onClick={() => setP(null)}>Choose another file</button></div>
          </>
        )}
      </div>
    </Modal>
  );
}

function SettingsForm({ data, onClose, onSaved }: { data: Data; onClose: () => void; onSaved: (m: string) => void }) {
  const [s, setS] = useState<Settings>(data.settings);
  const [key, setKey] = useState('');
  const { busy, err, run } = useAction();
  const setCode = (i: number, p: Partial<Code>) => setS({ ...s, codes: s.codes.map((c, j) => (j === i ? { ...c, ...p } : c)) });
  const setRest = (r: RuleSet, p: Partial<RestRule>) => setS({ ...s, rest: { ...s.rest, [r]: { ...s.rest[r], ...p } } });
  const pick = (from: number, to: number, now: number) => [...new Set([...Array.from({ length: to - from + 1 }, (_, i) => from + i), now])].sort((a, b) => a - b);
  async function save() {
    if (key && !(await run(() => api.put('/rotations/search-key', { key })))) return;
    if (await run(() => api.put('/rotations/settings', s))) onSaved('Settings saved.');
  }
  return (
    <Modal title="Rotation settings" onClose={onClose} wide>
      <div className="col">
        {err && <div className="flash err">{err}</div>}
        <div className="row" style={{ alignItems: 'flex-end' }}>
          <label className="field" style={{ width: 130 }}><span>Fly them to</span><input value={s.airport} maxLength={3} onChange={(e) => setS({ ...s, airport: e.target.value.toUpperCase() })} /></label>
          <label className="field" style={{ width: 150 }}><span>Land by, the day before</span><input type="time" value={s.arriveBy} onChange={(e) => setS({ ...s, arriveBy: e.target.value })} /></label>
          <label className="field" style={{ width: 170 }}><span>Dashboard looks ahead</span><select value={s.lookAheadDays} onChange={(e) => setS({ ...s, lookAheadDays: Number(e.target.value) })}>{[7, 14, 21, 30].map((n) => <option key={n} value={n}>{n} days</option>)}</select></label>
        </div>
        <Reminding data={data} value={s.reminders} onChange={(reminders) => setS({ ...s, reminders })} />
        <h3>Days off (rest check)</h3>
        <span className="small muted">The protected days off before and after each rotation (the grey days on the schedule), and how often that many days off in a row are due. Medevac and sked/charter fall under different CARs rules.</span>
        {(['medevac', 'sked'] as RuleSet[]).map((r) => (
          <div key={r} className="row rot-rest-rule" data-testid={`rot-rest-${r}`}>
            <b>{RULE[r].name}</b>
            <label className="field"><span>Protected days off</span><select value={s.rest[r].days} onChange={(e) => setRest(r, { days: Number(e.target.value) })} aria-label={`${RULE[r].name}: protected days off`}>{pick(1, 7, s.rest[r].days).map((n) => <option key={n} value={n}>{n} days</option>)}</select></label>
            <label className="field"><span>Due in every</span><select value={s.rest[r].window} onChange={(e) => setRest(r, { window: Number(e.target.value) })} aria-label={`${RULE[r].name}: due in every`}>{pick(10, 30, s.rest[r].window).map((n) => <option key={n} value={n}>{n} days</option>)}</select></label>
            <span className="small muted grow">{r === 'medevac' ? 'CARs 700.119(1)(b): 3 days off in a row in every 17 days.' : 'CARs 700.29(1)(d): 120 hours off in a row, with 5 nights, in every 504 hours (21 days).'} At most {s.rest[r].window - s.rest[r].days} days of work between them.</span>
          </div>
        ))}
        <h3>Duty codes</h3>
        <span className="small muted">Rotation, standby, training and extra days in a row make one rotation, with a flight in the day before the first. Each rotation code is medevac or sked, for the rest check. A day off counts as rest; every other code counts as work.</span>
        <div className="rot-codes-edit">
          {s.codes.map((c, i) => (
            <div key={i} className="rot-code-row">
              <input type="color" value={c.color ?? '#ffffff'} onChange={(e) => setCode(i, { color: e.target.value })} aria-label={`Colour of ${c.code}`} />
              <input value={c.code} onChange={(e) => setCode(i, { code: e.target.value })} aria-label="Code" style={{ width: 80 }} />
              <input value={c.label} onChange={(e) => setCode(i, { label: e.target.value })} aria-label={`What ${c.code} means`} className="grow" />
              <div className="seg" role="group" aria-label={`What ${c.code} is`}>
                {(['duty', 'extends', 'off', 'other'] as Kind[]).map((k) => <button key={k} aria-pressed={c.kind === k} onClick={() => setCode(i, { kind: k, rules: k === 'duty' ? c.rules ?? 'medevac' : null })}>{k === 'duty' ? 'Rotation' : k === 'extends' ? 'Standby / training' : k === 'off' ? 'Day off' : 'Other'}</button>)}
              </div>
              {c.kind === 'duty' && <div className="seg" role="group" aria-label={`Rules for ${c.code}`}>
                {(['medevac', 'sked'] as RuleSet[]).map((r) => <button key={r} aria-pressed={(c.rules ?? 'medevac') === r} onClick={() => setCode(i, { rules: r })}>{r === 'medevac' ? 'Medevac' : 'Sked'}</button>)}
              </div>}
              <button className="btn small" aria-label={`Remove ${c.code}`} onClick={() => setS({ ...s, codes: s.codes.filter((_, j) => j !== i) })}>✕</button>
            </div>
          ))}
          <div><button className="btn small" onClick={() => setS({ ...s, codes: [...s.codes, { code: '', label: '', kind: 'other', color: null, rules: null }] })}>+ Add a code</button></div>
        </div>
        <h3>Suggested flights</h3>
        <span className="small muted">Uses Google Flights through SerpApi (search only). Make a free account at serpapi.com (250 searches a month), then paste its API key here. {data.searchReady ? 'A key is saved.' : 'No key yet: Find flights still opens Google Flights.'}</span>
        <div className="row" style={{ alignItems: 'flex-end' }}>
          <label className="field grow"><span>SerpApi key</span><input type="password" autoComplete="off" value={key} placeholder={data.searchReady ? '•••••••• (saved)' : 'Paste the key'} onChange={(e) => setKey(e.target.value.trim())} /></label>
          {data.searchReady && <button className="btn danger" disabled={busy} onClick={async () => { if (await run(() => api.put('/rotations/search-key', { key: null }))) onSaved('Flight suggestions turned off.'); }}>Remove key</button>}
        </div>
        <div className="row"><button className="btn primary" disabled={busy} onClick={save}>Save</button><button className="btn" onClick={onClose}>Cancel</button></div>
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
      <h3>Flight reminders</h3>
      <span className="small muted">When a rotation is coming up and its flight in or home isn't booked yet, PTR sends a reminder by email and in the app. Each flight is reminded once at each day ticked, and it stops once the flight is booked or marked not needed.</span>
      <label className="check"><input type="checkbox" data-testid="rot-remind-on" checked={value.on} onChange={(e) => onChange({ ...value, on: e.target.checked })} /> Send reminders for flights not booked yet</label>
      {value.on && <>
        <div className="row rot-remind-days" role="group" aria-label="Remind this many days before the flight is needed">
          <span className="small">Remind</span>
          {REMIND_DAYS.map((n) => <label key={n} className="check"><input type="checkbox" checked={value.days.includes(n)} onChange={() => toggleDay(n)} /> {n === 0 ? 'on the day' : `${n} day${n === 1 ? '' : 's'}`}</label>)}
          <span className="small muted">before it's needed</span>
        </div>
        <div className="seg" role="group" aria-label="Who is reminded">
          <button aria-pressed={value.people === null} data-testid="rot-remind-admins" onClick={() => onChange({ ...value, people: null })}>Every admin</button>
          <button aria-pressed={value.people !== null} data-testid="rot-remind-pick" onClick={() => onChange({ ...value, people: value.people ?? data.reminded.map((u) => u.id) })}>Only the people I pick</button>
        </div>
        {value.people === null
          ? <span className="small muted">Now: {data.reminded.map((u) => u.name).join(', ') || 'no admins with an account'}.</span>
          : <div className="rot-remind-people">
              {data.staff.map((u) => <label key={u.id} className="check"><input type="checkbox" checked={chosen.includes(u.id)} onChange={() => togglePerson(u.id)} aria-label={`Remind ${u.name}`} /> {u.name} <span className="small muted">{u.email}</span></label>)}
              {!chosen.length && <span className="small" style={{ color: 'var(--bad)' }}>Pick at least one person, or nobody is reminded.</span>}
            </div>}
        <div className="row" style={{ alignItems: 'center' }}>
          <button className="btn small" disabled={busy} data-testid="rot-remind-now" onClick={sendNow}>Send today's reminders now</button>
          <span className="small muted">{err ?? sent ?? 'They go out each morning by themselves. This uses the saved settings.'}</span>
        </div>
      </>}
    </div>
  );
}

function PersonForm({ data, person, onClose, onSaved }: { data: Data; person: Person; onClose: () => void; onSaved: (m: string) => void }) {
  const [home, setHome] = useState(person.homeAirport ?? '');
  const [books, setBooks] = useState(person.booksFlights);
  const [pilotId, setPilotId] = useState<number | null>(person.pilotId);
  const [tags, setTags] = useState<string[]>(person.tags);
  const [tag, setTag] = useState('');
  const { busy, err, run } = useAction();
  const rots = data.rotations.filter((r) => r.personId === person.id);
  // Tags already used on someone, to pick from instead of typing them again.
  const used = [...new Set(data.people.flatMap((p) => p.tags))].filter((t) => !tags.some((x) => x.toLowerCase() === t.toLowerCase())).sort();
  const add = (t: string) => { const v = t.trim().slice(0, 40); if (v && !tags.some((x) => x.toLowerCase() === v.toLowerCase())) setTags([...tags, v]); setTag(''); };
  return (
    <Modal title={person.name} onClose={onClose}>
      <div className="col">
        {err && <div className="flash err">{err}</div>}
        {person.group && <span className="small muted">{person.group}</span>}
        <label className="check"><input type="checkbox" checked={books} onChange={(e) => setBooks(e.target.checked)} /> The office books this person's flights</label>
        <label className="field" style={{ width: 160 }}><span>Flies from</span><input value={home} maxLength={3} placeholder="YYZ" onChange={(e) => setHome(e.target.value.toUpperCase())} /></label>
        <label className="field"><span>Person in PTR</span><select value={pilotId ?? ''} onChange={(e) => setPilotId(e.target.value ? Number(e.target.value) : null)}>
          <option value="">Not in PTR</option>{data.pilots.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
        <div className="col" style={{ gap: 6 }}>
          <span className="field-label small"><b>Tags</b> <span className="muted">Notes to remember when booking, like "Air Canada only"</span></span>
          {tags.length > 0 && <div className="chips">{tags.map((t) => <button key={t} className="chip on" onClick={() => setTags(tags.filter((x) => x !== t))} aria-label={`Remove the tag ${t}`}>{t} ✕</button>)}</div>}
          <div className="row" style={{ gap: 6 }}>
            <input value={tag} maxLength={40} placeholder="New tag" onChange={(e) => setTag(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); add(tag); } }} data-testid="rot-tag-input" style={{ flex: 1 }} />
            <button className="btn small" disabled={!tag.trim() || tags.length >= 12} onClick={() => add(tag)} data-testid="rot-tag-add">Add</button>
          </div>
          {used.length > 0 && <div className="chips">{used.map((t) => <button key={t} className="chip" disabled={tags.length >= 12} onClick={() => add(t)}>+ {t}</button>)}</div>}
        </div>
        {rots.length > 0 && <div className="small"><b>Rotations</b>{rots.map((r) => <div key={r.start}>{dayText(r.start)} – {dayText(r.end)} <CodeChips codes={r.codes} all={data.settings.codes} /></div>)}</div>}
        <div className="row"><button className="btn primary" disabled={busy} onClick={async () => { if (await run(() => api.patch(`/rotations/people/${person.id}`, { homeAirport: home, booksFlights: books, pilotId, tags }))) onSaved(`Saved: ${person.name}.`); }}>Save</button><button className="btn" onClick={onClose}>Cancel</button>
          {data.sheet?.groups.some((g) => g.people.includes(person.id)) && <button className="btn danger" style={{ marginLeft: 'auto' }} disabled={busy} onClick={async () => { if (await run(() => api.del(`/rotations/months/${data.month}/people/${person.id}`))) onSaved(`${person.name} taken off ${monthName(data.month)}.`); }}>Take off {monthName(data.month)}</button>}</div>
      </div>
    </Modal>
  );
}

function DayForm({ data, person, day, code, onClose, onSaved }: { data: Data; person: Person; day: string; code: string | null; onClose: () => void; onSaved: (m: string) => void }) {
  const { busy, err, run } = useAction();
  const [to, setTo] = useState(day);
  const ends: string[] = [];
  for (let x = day; x <= data.last; x = addDays(x, 1)) ends.push(x);
  const set = async (c: string | null) => {
    if (await run(() => api.put('/rotations/days', { personId: person.id, day, to, code: c })))
      onSaved(`${person.name}, ${dayText(day)}${to !== day ? ` to ${dayText(to)}` : ''}: ${c ?? 'cleared'}.`);
  };
  const chip = (c: Code): ReactNode => (
    <button key={c.code} className={`chip ${c.code === code ? 'on' : ''}`} disabled={busy} onClick={() => set(c.code)} title={c.label} aria-label={c.label ? `${c.code}: ${c.label}` : c.code}>
      <span className="rot-code" style={{ background: c.color ?? '#EEF0F3', color: inkOn(c.color) }}>{c.code}</span>{c.label && <span className="small">{c.label}</span>}
    </button>
  );
  const pr = data.rest.protected.find((x) => x.personId === person.id && x.day === day);
  return (
    <Modal title={`${person.name}, ${dayText(day)}`} onClose={onClose}>
      <div className="col">
        {err && <div className="flash err">{err}</div>}
        <label className="field" style={{ width: 200 }}><span>Until</span><select value={to} onChange={(e) => setTo(e.target.value)} data-testid="rot-day-to">
          {ends.map((x) => <option key={x} value={x}>{x === day ? 'Just this day' : dayText(x)}</option>)}</select></label>
        <span className="small muted">Tap a code. Re-importing the month's spreadsheet replaces changes made here.</span>
        {pr && <div className="flash warn" style={{ padding: '8px 12px' }}>This is a protected day off: the office keeps {data.settings.rest[pr.rule].days} days off before and after {RULE[pr.rule].name.toLowerCase()} rotations. Training or travel here is fine as long as the rest check stays clear.</div>}
        {codeGroups(data.settings.codes).map((g) => (
          <div key={g.title} className="col" style={{ gap: 4 }}><span className="tiny muted rot-chip-head">{g.title}</span><div className="chips">{g.codes.map(chip)}</div></div>
        ))}
        <div className="row">{(code || to !== day) && <button className="btn" disabled={busy} onClick={() => set(null)}>{to !== day ? 'Clear these days' : 'Clear the day'}</button>}<button className="btn" onClick={onClose}>Cancel</button></div>
      </div>
    </Modal>
  );
}

/** Who the office flies in: tick a whole group (the jets, the medevac captains) or single people, with where each flies from. */
function FlyInForm({ data, onClose, onSaved }: { data: Data; onClose: () => void; onSaved: (m: string) => void }) {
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
    <Modal title="Crew travel" onClose={onClose} wide>
      <div className="col">
        {err && <div className="flash err">{err}</div>}
        <span className="small muted">Switch on the people whose flights you book. Each needs a flight in before every rotation and a flight home after it.</span>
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
                <input className="rot-fly-home" value={home[p.id] ?? ''} maxLength={3} placeholder="Home base" disabled={!on[p.id]} aria-label={`${p.name} flies from`} onChange={(e) => setHome({ ...home, [p.id]: e.target.value.toUpperCase() })} />
              </div>
            ))}
          </section>
        ))}
        <div className="row"><button className="btn primary" disabled={busy} onClick={save} data-testid="rot-fly-save">Save</button><button className="btn" onClick={onClose}>Cancel</button></div>
      </div>
    </Modal>
  );
}

/** Adds someone to this month mid-month: a person already on an earlier schedule, or a new name. */
interface OnboardGroup { group: string | null; position: string | null; medevac: boolean; people: { id: number; name: string; match: { pilotId: number; name: string } | null }[] }
interface OnboardChoice { include: boolean; linkTo: number | null; position: string; medevac: boolean }
/** Everyone on the month's schedule who isn't in PTR yet, added as pilots with their name and position only: no
 *  account, email, phone or anything personal (Taiyo, 16 Dec). Someone who may already be in PTR is linked instead. */
function OnboardForm({ month, onClose, onSaved }: { month: string; onClose: () => void; onSaved: (m: string) => void }) {
  const d = useLoad(() => api.get<{ positions: string[]; groups: OnboardGroup[] }>(`/rotations/onboard?month=${month}`), [month]);
  const [pick, setPick] = useState<Record<number, OnboardChoice>>({});
  const { busy, err, run } = useAction();
  useEffect(() => {
    if (!d.data) return;
    const next: Record<number, OnboardChoice> = {};
    for (const g of d.data.groups) for (const p of g.people) next[p.id] = { include: true, linkTo: p.match?.pilotId ?? null, position: g.position ?? '', medevac: g.medevac };
    setPick(next);
  }, [d.data]);
  if (!d.data) return <Modal title="Add to PTR as pilots" onClose={onClose}><Loading error={d.error} /></Modal>;
  const set = (id: number, c: Partial<OnboardChoice>) => setPick((x) => ({ ...x, [id]: { ...x[id], ...c } }));
  const setGroup = (g: OnboardGroup, c: Partial<OnboardChoice>) => setPick((x) => { const y = { ...x }; for (const p of g.people) if (!y[p.id]?.linkTo) y[p.id] = { ...y[p.id], ...c }; return y; });
  const chosen = Object.entries(pick).filter(([, c]) => c.include);
  const missing = chosen.filter(([, c]) => !c.linkTo && !c.position).length;
  const adding = chosen.filter(([, c]) => !c.linkTo).length;
  async function save() {
    const people = chosen.map(([id, c]) => ({ personId: Number(id), linkTo: c.linkTo, position: c.linkTo ? null : c.position, medevac: c.medevac }));
    const r = await run(() => api.post<{ added: number; linked: number }>('/rotations/onboard', { people }));
    if (r) onSaved(`Added ${r.added} pilot${r.added === 1 ? '' : 's'} to PTR${r.linked ? `, and linked ${r.linked} already in it` : ''}. Their binders are under Pilots, with no email or personal details.`);
  }
  const posSelect = (value: string, onChange: (v: string) => void, label: string) => (
    <select value={value} onChange={(e) => onChange(e.target.value)} aria-label={label}>
      <option value="">Pick a position</option>{d.data!.positions.map((p) => <option key={p} value={p}>{p}</option>)}
    </select>
  );
  return (
    <Modal title="Add to PTR as pilots" onClose={onClose} wide>
      <div className="col" data-testid="rot-onboard-form">
        {err && <div className="flash err">{err}</div>}
        <span className="small muted">Each person gets a binder in PTR with their name and position only: no sign-in, no email, no phone number and no personal details. Their requirements come from the position, as for any pilot. Add an email later on their binder if they should sign in.</span>
        {!d.data.groups.length && <p className="muted">Everyone on this month's schedule is already in PTR.</p>}
        {d.data.groups.map((g) => (
          <div key={g.group ?? '-'} className="col rot-onboard-group">
            <div className="row" style={{ alignItems: 'center', gap: 10 }}>
              <b className="grow">{g.group ?? 'Not in a group'}</b>
              <span className="small muted">Everyone:</span>
              {posSelect('', (v) => v && setGroup(g, { position: v }), `Position for everyone in ${g.group ?? 'no group'}`)}
              <label className="check"><input type="checkbox" checked={g.people.every((p) => pick[p.id]?.medevac)} onChange={(e) => setGroup(g, { medevac: e.target.checked })} /> Medevac</label>
            </div>
            {g.people.map((p) => { const c = pick[p.id]; if (!c) return null; return (
              <div key={p.id} className="row rot-onboard-row" data-testid="rot-onboard-row">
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
        {missing > 0 && <span className="small" style={{ color: 'var(--bad)' }}>Pick a position for {missing} more {missing === 1 ? 'person' : 'people'}.</span>}
        <div className="row"><button className="btn primary" disabled={busy || !chosen.length || missing > 0} onClick={save} data-testid="rot-onboard-save">{adding ? `Add ${adding} pilot${adding === 1 ? '' : 's'}` : 'Link them'}</button><button className="btn" onClick={onClose}>Cancel</button></div>
      </div>
    </Modal>
  );
}

function AddPersonForm({ data, onClose, onSaved }: { data: Data; onClose: () => void; onSaved: (m: string) => void }) {
  const inMonth = new Set((data.sheet?.groups ?? []).flatMap((g) => g.people));
  const others = data.people.filter((p) => !inMonth.has(p.id));
  const groupNames = [...new Set([...(data.sheet?.groups ?? []).map((g) => g.name), ...data.people.map((p) => p.group ?? '')])].filter(Boolean);
  const [name, setName] = useState('');
  const [group, setGroup] = useState(groupNames[0] ?? '');
  const { busy, err, run } = useAction();
  const known = data.people.find((p) => p.name.toLowerCase() === name.trim().toLowerCase());
  async function add() {
    if (await run(() => api.post(`/rotations/months/${data.month}/people`, { name: name.trim(), group: group || null }))) onSaved(`${name.trim()} added to ${monthName(data.month)}. Tap their days to fill them in.`);
  }
  return (
    <Modal title={`Add to ${monthName(data.month)}`} onClose={onClose}>
      <div className="col">
        {err && <div className="flash err">{err}</div>}
        {others.length > 0 && <div className="chips">{others.map((p) => <button key={p.id} className={`chip ${known?.id === p.id ? 'on' : ''}`} onClick={() => { setName(p.name); if (p.group) setGroup(p.group); }}>{p.name}</button>)}</div>}
        <label className="field"><span>Name</span><input value={name} onChange={(e) => setName(e.target.value)} placeholder="First Last" data-testid="rot-add-name" /></label>
        <label className="field"><span>Group</span><input list="rot-groups" value={group} onChange={(e) => setGroup(e.target.value)} data-testid="rot-add-group" />
          <datalist id="rot-groups">{groupNames.map((g) => <option key={g} value={g} />)}</datalist></label>
        <div className="row"><button className="btn primary" disabled={busy || name.trim().length < 2} onClick={add} data-testid="rot-add-save">Add</button><button className="btn" onClick={onClose}>Cancel</button></div>
      </div>
    </Modal>
  );
}

interface Proposal { personId: number | null; name: string | null; kind: 'in' | 'home'; day: string | null; rotation: { start: string; end: string; codes: string[] } | null; legs: Leg[]; confirmation: string | null; why: string }
interface ReadBack { passenger: string | null; reference: string | null; legs: Leg[]; proposals: Proposal[]; fileName: string | null }

/** A Melon itinerary (the calendar file, the PDF, or the email pasted in): its flights, matched to the person and
 *  rotation, checked by the office before anything is saved. */
function ItineraryForm({ data, onClose, onSaved }: { data: Data; onClose: () => void; onSaved: (m: string) => void }) {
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
            <label className="field"><span>Itinerary: PDF, photo or screenshot, calendar file, or email</span><input type="file" accept=".ics,.pdf,.eml,.txt,.html,.png,.jpg,.jpeg,text/calendar,application/pdf,image/png,image/jpeg" disabled={busy} onChange={(e) => e.target.files?.[0] && upload(e.target.files[0])} data-testid="rot-itin-file" />
              <span className="hint">Any layout: Melon's, the travel agency's or the airline's. A photo or screenshot is read with the same text reader as the document library; check what it found before saving. A calendar file names nobody, so name it after the traveller ("itinerary hunter.ics").</span></label>
            <label className="field"><span>Or paste the itinerary email</span><textarea value={paste} onChange={(e) => setPaste(e.target.value)} /></label>
            {paste.trim() && <div><button className="btn" disabled={busy} onClick={async () => got(await run(() => api.post<ReadBack>('/rotations/itinerary', { text: paste })))}>Read it</button></div>}
          </>
        ) : (
          <>
            <div className="small">{read.passenger ? <>For <b>{read.passenger}</b></> : 'No name in it'}{read.reference ? <> · Confirmation <b>{read.reference}</b></> : ''}{read.fileName ? <span className="muted"> · {read.fileName}</span> : ''}</div>
            {read.proposals.map((p, i) => {
              const k = picks[i];
              const set = (x: Partial<typeof k>) => setPicks(picks.map((y, j) => (j === i ? { ...y, ...x } : y)));
              const rots: { start: string; end: string; codes: string[] }[] = rotsOf(k.personId, p.kind);
              // The rotation it was matched to can be in another month than the one on screen.
              if (p.rotation && k.personId === p.personId && !rots.some((r) => r.start === p.rotation!.start)) rots.push(p.rotation);
              const before = existing(k.personId, p.kind, k.day);
              return (
                <section key={i} className="rot-itin card" data-testid="rot-itin-part">
                  <label className="check"><input type="checkbox" checked={k.on} onChange={(e) => set({ on: e.target.checked })} /> <b>Flight {p.kind === 'in' ? 'in' : 'home'}</b></label>
                  <div className="small">{p.legs.map((l) => <div key={l.flight + l.date}>{l.flight} · {l.from} → {l.to} · {dayText(l.date)} {clock(l.departs)}{l.arrives ? ` → ${clock(l.arrives)}` : ''}</div>)}</div>
                  <div className="row" style={{ gap: 8 }}>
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
            <div className="row"><button className="btn primary" disabled={busy || !picks.some((k) => k.on && k.personId && k.day)} onClick={save} data-testid="rot-itin-save">Save</button><button className="btn" onClick={() => setRead(null)}>Another file</button></div>
          </>
        )}
      </div>
    </Modal>
  );
}
