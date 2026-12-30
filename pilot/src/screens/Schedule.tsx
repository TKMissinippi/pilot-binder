// The pilots' schedule as the office published it: who is on what, each day. Read only. No flights, no draft.
import { useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { goBack } from '../router';
import { Icon } from '../icons';
import { DateLeaf, Header, Loading, useLoad } from '../ui';

export interface MySchedule {
  month: string; months: string[]; today: string;
  groups: { name: string; people: { id: number; name: string; me: boolean }[] }[];
  days: { personId: number; day: string; code: string }[];
  codes: { code: string; label: string; color: string | null; kind: 'duty' | 'extends' | 'off' | 'other' }[];
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const DOW = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];
const monthName = (m: string) => `${MONTHS[Number(m.slice(5, 7)) - 1]} ${m.slice(0, 4)}`;
const short = (d: string) => `${MONTHS[Number(d.slice(5, 7)) - 1].slice(0, 3)} ${Number(d.slice(8, 10))}`;
const inkOn = (hex: string | null) => { if (!hex) return 'var(--ink)'; const n = parseInt(hex.slice(1), 16); return ((n >> 16) * 299 + ((n >> 8) & 255) * 587 + (n & 255) * 114) / 1000 > 140 ? '#14182B' : '#fff'; };
const daysOf = (m: string) => { const n = new Date(Date.UTC(Number(m.slice(0, 4)), Number(m.slice(5, 7)), 0)).getUTCDate(); return Array.from({ length: n }, (_, i) => `${m}-${String(i + 1).padStart(2, '0')}`); };

/** This person's days in words: runs of the same code, days off left out. */
export function myRuns(s: MySchedule) {
  const me = s.groups.flatMap((g) => g.people).find((p) => p.me);
  if (!me) return [];
  const kind = new Map(s.codes.map((c) => [c.code, c.kind]));
  const mine = s.days.filter((d) => d.personId === me.id && kind.get(d.code) !== 'off').sort((x, y) => x.day.localeCompare(y.day));
  const runs: { code: string; from: string; to: string }[] = [];
  for (const d of mine) {
    const r = runs.at(-1);
    if (r && r.code === d.code && Number(d.day.slice(8)) === Number(r.to.slice(8)) + 1) r.to = d.day; else runs.push({ code: d.code, from: d.day, to: d.day });
  }
  return runs;
}

export function ScheduleScreen() {
  const [month, setMonth] = useState<string | null>(() => { const m = new URLSearchParams(location.search).get('month'); return m && /^\d{4}-\d{2}$/.test(m) ? m : null; });
  const { data, error, reload } = useLoad(() => api.get<MySchedule>(`/my/schedule${month ? `?month=${month}` : ''}`), [month]);
  const wrap = useRef<HTMLDivElement>(null);
  // Opens on today when the month has it, or else on the 1st.
  useEffect(() => {
    const w = wrap.current, t = w?.querySelector<HTMLElement>('th.today');
    if (w) w.scrollLeft = t ? t.offsetLeft - w.clientWidth / 2 : 0;
  }, [data?.month]);
  const back = () => goBack('/me');
  if (!data) return <div className="screen"><Header title="Crew schedule" back={back} /><Loading error={error} onRetry={reload} /></div>;
  const days = daysOf(data.month);
  const code = new Map(data.codes.map((c) => [c.code, c]));
  const at = new Map(data.days.map((d) => [`${d.personId}|${d.day}`, d.code]));
  // By date, not by place in the list: a link can open a month that has no schedule yet.
  const before = data.months.filter((m) => m < data.month).at(-1);
  const after = data.months.find((m) => m > data.month);
  const runs = myRuns(data);
  return (
    <div className="screen sched" data-testid="schedule">
      <Header title="Crew schedule" back={back} />
      <div className="sched-month">
        <button className="icon-btn" aria-label="Month before" disabled={!before} onClick={() => setMonth(before!)}><Icon i="left" w={2.2} /></button>
        <b>{monthName(data.month)}</b>
        <button className="icon-btn" aria-label="Month after" disabled={!after} onClick={() => setMonth(after!)}><Icon i="right" w={2.2} /></button>
      </div>
      {error && <Loading error={error} onRetry={reload} />}
      {!data.groups.length ? <p className="none">No schedule published for this month yet</p> : (
        <>
          {runs.length > 0 && (
            <section className="group" data-testid="schedule-mine">
              <h2>Your days</h2>
              <ul className="list">
              {runs.map((r) => {
                const k = code.get(r.code);
                return (
                  <li key={r.from} className={`list-row still ${r.to < data.today ? 'past' : ''}`}>
                    <DateLeaf d={r.from} />
                    <span className="grow"><span className="row-title">{k?.label || r.code}</span><span className="row-sub">{short(r.from)}{r.to !== r.from ? ` to ${short(r.to)}` : ''}</span></span>
                    <span className="sched-code" style={{ background: k?.color ?? '#EFF0F6', color: inkOn(k?.color ?? null) }}>{r.code}</span>
                  </li>
                );
              })}
              </ul>
            </section>
          )}
          <h2 className="sched-all">Everyone</h2>
          <div className="sched-wrap" ref={wrap}>
            <table className="sched-grid">
              <thead><tr><th className="sched-name" />{days.map((d) => <th key={d} className={d === data.today ? 'today' : undefined}>{DOW[new Date(`${d}T12:00:00Z`).getUTCDay()]}<br />{Number(d.slice(8))}</th>)}</tr></thead>
              <tbody>
                {data.groups.map((g) => [
                  g.name ? <tr key={`g-${g.name}`} className="sched-group"><th colSpan={days.length + 1}><span>{g.name}</span></th></tr> : null,
                  ...g.people.map((p) => (
                    <tr key={`${g.name}-${p.id}`} className={p.me ? 'me' : undefined}>
                      <th className="sched-name">{p.name}</th>
                      {days.map((d) => { const c = at.get(`${p.id}|${d}`); const k = c ? code.get(c) : undefined; return <td key={d} aria-label={`${p.name}, ${short(d)}: ${c ?? 'nothing'}`} style={c ? { background: k?.color ?? '#fff', color: inkOn(k?.color ?? null) } : undefined}>{c ?? ''}</td>; })}
                    </tr>
                  )),
                ])}
              </tbody>
            </table>
          </div>
          <div className="sched-key">{data.codes.filter((c) => c.label).map((c) => <span key={c.code}><span className="sched-code" style={{ background: c.color ?? '#EFF0F6', color: inkOn(c.color) }}>{c.code}</span>{c.label}</span>)}</div>
        </>
      )}
    </div>
  );
}
