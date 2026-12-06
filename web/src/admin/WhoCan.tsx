import { useState } from 'react';
import { api, type Role } from '../api';
import { navigate } from '../router';
import { fmt, Loading, ROLE_LABEL, useLoad } from '../ui';

interface Cell { value: string | null; label: string; says: string; from: Role | null }
interface Person { id: number; name: string; email: string; status: string; accessEndsAt: string | null; lastSignIn: string | null; roles: Role[]; fleets: string[]; active: boolean; can: Record<string, Cell> }
interface Report { areas: string[]; rules: { key: string; area: string; label: string }[]; people: Person[] }

const FILTERS: Role[] = ['admin', 'chief_pilot', 'training_captain', 'auditor', 'pilot'];
// Values that mean "cannot", shown faded so what people *can* do stands out.
const NONE = new Set(['none', 'no', 'never']);

function accessText(p: Person) {
  return p.roles.map((r) => (r === 'training_captain' && p.fleets.length ? `${ROLE_LABEL[r]} (${p.fleets.join(', ')})`
    : r === 'auditor' && p.accessEndsAt ? `${ROLE_LABEL[r]} until ${fmt(p.accessEndsAt.slice(0, 10))}` : ROLE_LABEL[r])).join(', ');
}

/** Who can do what: one row per person, one column per access rule, each cell the level their access gives them.
 *  Read only: a person's access is changed on Users and access, and what each access can do on Access levels. */
export function WhoCan() {
  const d = useLoad(() => api.get<Report>('/who-can-do-what'));
  const [q, setQ] = useState('');
  const [role, setRole] = useState<Role | ''>('');
  const [areas, setAreas] = useState<string[] | null>(null);
  const [showOff, setShowOff] = useState(false);
  // The cell last tapped, explained above the table (a tooltip alone never shows on a tablet).
  const [picked, setPicked] = useState<{ person: string; rule: string; cell: Cell | undefined } | null>(null);
  if (!d.data) return <Loading error={d.error} />;
  const r = d.data;
  const on = areas ?? r.areas;
  const rules = r.rules.filter((x) => on.includes(x.area));
  const people = r.people.filter((p) => (showOff || p.active)
    && (!q || `${p.name} ${p.email}`.toLowerCase().includes(q.toLowerCase())) && (!role || p.roles.includes(role)));
  const offCount = r.people.filter((p) => !p.active).length;
  const toggleArea = (a: string) => { const next = on.includes(a) ? on.filter((x) => x !== a) : [...on, a]; setAreas(next.length ? r.areas.filter((x) => next.includes(x)) : r.areas); };

  function csv() {
    const esc = (s: string) => (/[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
    const head = ['Name', 'Email', 'Access', 'Account', ...r.rules.map((x) => `${x.area}: ${x.label}`)];
    const lines = [head, ...people.map((p) => [p.name, p.email, accessText(p), p.active ? 'Active' : 'Turned off or ended', ...r.rules.map((x) => p.can[x.key]?.label ?? '')])];
    const blob = new Blob([lines.map((l) => l.map(esc).join(',')).join('\r\n') + '\r\n'], { type: 'text/csv' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = `who-can-do-what-${new Date().toISOString().slice(0, 10)}.csv`; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  return (
    <>
      <div className="row between no-print-gap">
        <div><h1>Who can do what</h1><div className="muted small">Everyone with an account and what their access lets them do, as of {fmt(new Date().toISOString().slice(0, 10))}. Change a person on Users and access, or what an access can do on Access levels.</div></div>
        <div className="row no-print"><button className="btn" onClick={csv}>Download CSV</button><button className="btn" onClick={() => window.print()}>Print</button></div>
      </div>
      <section className="card row no-print" style={{ flexWrap: 'wrap' }}>
        <label className="field grow" style={{ maxWidth: 300 }}><span className="small">Search</span><input type="search" value={q} onChange={(e) => setQ(e.target.value)} /></label>
        <div className="col" style={{ gap: 6 }}>
          <span className="small">Access</span>
          <div className="chips" role="group" aria-label="Access">
            <button type="button" className={`chip ${role === '' ? 'on' : ''}`} aria-pressed={role === ''} onClick={() => setRole('')}>Everyone</button>
            {FILTERS.map((f) => { const n = r.people.filter((p) => (showOff || p.active) && p.roles.includes(f)).length; return n > 0 && (
              <button type="button" key={f} className={`chip ${role === f ? 'on' : ''}`} aria-pressed={role === f} onClick={() => setRole(role === f ? '' : f)}>{ROLE_LABEL[f]} · {n}</button>); })}
          </div>
        </div>
        <div className="col" style={{ gap: 6 }}>
          <span className="small">Show rules for</span>
          <div className="chips" role="group" aria-label="Rules shown">
            {r.areas.map((a) => <button type="button" key={a} className={`chip ${on.includes(a) ? 'on' : ''}`} aria-pressed={on.includes(a)} onClick={() => toggleArea(a)}>{a}</button>)}
          </div>
        </div>
        {offCount > 0 && <label className="row small" style={{ gap: 6, alignSelf: 'end', minHeight: 44 }}><input type="checkbox" checked={showOff} onChange={(e) => setShowOff(e.target.checked)} />Show turned-off and ended accounts ({offCount})</label>}
      </section>
      <div className="card small no-print" aria-live="polite" data-testid="cell-note" style={{ padding: '10px 14px' }}>
        {picked
          ? <><b>{picked.person}</b> · {picked.rule}: <b>{picked.cell?.label ?? 'No'}</b>. {picked.cell?.from ? <>{picked.cell.says} <span className="muted">Given by {ROLE_LABEL[picked.cell.from]} access.</span></> : 'No access.'}</>
          : <span className="muted">Tap a cell to see what it means and which access gives it.</span>}
      </div>
      <section className="card who-can" style={{ padding: 0 }}>
        <div className="who-can-scroll">
          <table className="list who-can-table">
            <thead>
              <tr className="area-row"><th rowSpan={2} className="sticky">Person</th>
                {on.map((a) => { const n = rules.filter((x) => x.area === a).length; return n > 0 && <th key={a} colSpan={n} className="area">{a}</th>; })}
                <th rowSpan={2} className="no-print" />
              </tr>
              <tr>{rules.map((x) => <th key={x.key} className="rule">{x.label}</th>)}</tr>
            </thead>
            <tbody>{people.map((p) => (
              <tr key={p.id} className={p.active ? '' : 'off'}>
                <td className="sticky">
                  <b>{p.name}</b>{!p.active && <span className="tiny muted"> (turned off)</span>}
                  <div className="access-tags" style={{ marginTop: 4 }}>
                    {p.roles.length ? p.roles.map((x) => (x === 'training_captain' && p.fleets.length
                      ? p.fleets.map((f) => <span key={x + f} className={`access-tag ${x}`}>{ROLE_LABEL[x]} · {f}</span>)
                      : <span key={x} className={`access-tag ${x}`}>{ROLE_LABEL[x]}</span>)) : <span className="tiny muted">No access</span>}
                  </div>
                </td>
                {rules.map((x) => {
                  const c = p.can[x.key];
                  const none = !c?.value || NONE.has(c.value);
                  const why = c?.from ? `${c.says} (from ${ROLE_LABEL[c.from]})` : 'No access.';
                  return <td key={x.key} className={`lvl${none ? ' none' : ''}`} title={why} data-rule={x.key} tabIndex={0}
                    onClick={() => setPicked({ person: p.name, rule: x.label, cell: c })} onKeyDown={(e) => { if (e.key === 'Enter') setPicked({ person: p.name, rule: x.label, cell: c }); }}>{c?.label ?? '—'}</td>;
                })}
                <td className="actions no-print"><div><button className="btn small" aria-label={`Change ${p.name}`} onClick={() => navigate(`/users?person=${p.id}`)}>Change</button></div></td>
              </tr>
            ))}</tbody>
          </table>
        </div>
        {!people.length && <div className="muted small" style={{ padding: 12 }}>Nobody matches.</div>}
      </section>
      <p className="tiny muted print-only">Printed from Pilot Binder, {new Date().toLocaleString('en-CA', { dateStyle: 'medium', timeStyle: 'short' })}. {people.length} {people.length === 1 ? 'person' : 'people'}.</p>
    </>
  );
}
