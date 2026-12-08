import { useState } from 'react';
import { api, type Role } from '../api';
import { Flash, Loading, Modal, ROLE_LABEL, useAction, useLoad } from '../ui';

interface Option { value: string; label: string; says: string }
interface Rule { key: string; area: string; label: string; options: Option[]; byRole: Record<Role, { value: string; def: string; choices: string[]; why: string | null }> }
interface Page { areas: string[]; roles: { role: Role; people: number; choices: number }[]; rules: Rule[] }
const people = (n: number) => `${n} ${n === 1 ? 'person' : 'people'}`;
const AREA_ICON: Record<string, string> = { Approving: '✓', 'Binders and documents': '▤', 'Running the binder': '⚙' };

/** What each kind of access can do. One access at a time: set its levels, then save. Rules with a shield are
 *  fixed (the server refuses to change them), and every rule says in a sentence what its level means. */
export function AccessLevels() {
  const d = useLoad(() => api.get<Page>('/access-levels'));
  const [role, setRole] = useState<Role>('chief_pilot');
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [confirm, setConfirm] = useState(false);
  const [flash, setFlash] = useState<string | null>(null);
  const { busy, err, run } = useAction();
  if (!d.data) return <Loading error={d.error} />;
  const { roles, rules, areas } = d.data;
  const info = roles.find((r) => r.role === role)!;
  const changed = rules.filter((r) => draft[r.key] != null && draft[r.key] !== r.byRole[role].value);
  const labelOf = (r: Rule, v: string) => r.options.find((o) => o.value === v)?.label ?? v;
  const pick = (r: Role) => { if (r === role) return; if (changed.length) { setFlash(`Save or undo your ${changed.length === 1 ? 'change' : 'changes'} to ${ROLE_LABEL[role]} first.`); return; } setFlash(null); setRole(r); setDraft({}); };
  async function save() {
    const r = await run(() => api.put<{ changes: unknown[] }>(`/access-levels/${role}`, { values: Object.fromEntries(changed.map((c) => [c.key, draft[c.key]])) }));
    setConfirm(false);
    if (r) { setFlash(`${ROLE_LABEL[role]} saved. It applies from now and is in the audit log.`); setDraft({}); d.reload(); }
  }
  // Admin, Pilot and Auditor are what they are (an admin has one choice); Chief Pilot and Training Captain are the office's to shape.
  const BUILT_IN: Role[] = ['admin', 'pilot', 'auditor'];
  const group = (builtIn: boolean) => roles.filter((r) => BUILT_IN.includes(r.role) === builtIn);
  return (
    <>
      <div><h1>Access levels</h1><div className="muted small">What each kind of access can do. Choose one, set its levels, then save. Rules with a shield are fixed to protect personal documents. Who holds which access is set on Users and access.</div></div>
      <Flash msg={flash} onClose={() => setFlash(null)} />
      {err && <div className="flash err">{err}</div>}
      <div className="levels">
        <nav className="card levels-roles" aria-label="Kinds of access">
          {([[true, 'Built in', 'Mostly fixed.'], [false, 'Yours to set', 'Change these to suit how you work.']] as [boolean, string, string][]).map(([b, title, sub]) => (
            <div key={title}>
              <div className="tiny muted" style={{ fontWeight: 700, padding: '8px 10px 0' }}>{title}</div>
              <div className="tiny muted" style={{ padding: '0 10px 4px' }}>{sub}</div>
              {group(b).map((r) => (
                <button key={r.role} type="button" className={r.role === role ? 'on' : ''} aria-current={r.role === role ? 'true' : undefined} onClick={() => pick(r.role)}>
                  <span>{ROLE_LABEL[r.role]}</span><span className="tiny">{b && <span aria-hidden="true">🛡 </span>}{people(r.people)}</span>
                </button>
              ))}
            </div>
          ))}
        </nav>
        <div className="col" style={{ gap: 16, minWidth: 0 }}>
          {areas.map((area) => (
            <section className="card" key={area}>
              <h2><span aria-hidden="true">{AREA_ICON[area]} </span>{area}</h2>
              <div className="levels-grid">
                {rules.filter((r) => r.area === area).map((r) => {
                  const mine = r.byRole[role];
                  const value = draft[r.key] ?? mine.value;
                  const says = r.options.find((o) => o.value === value)?.says ?? '';
                  const fixed = mine.choices.length === 0;
                  return (
                    <label className="field" key={r.key} data-rule={r.key}>
                      <span className="small">{r.label}</span>
                      {fixed
                        ? <div className="level-fixed"><span>{labelOf(r, value)}</span><span aria-hidden="true">🛡</span></div>
                        : <select className={value !== mine.value ? 'changed' : ''} value={value} onChange={(e) => setDraft({ ...draft, [r.key]: e.target.value })}>
                          {r.options.filter((o) => mine.choices.includes(o.value)).map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                        </select>}
                      <span className={`tiny ${fixed ? 'warn-text' : 'muted'}`} style={{ fontWeight: 400 }}>{fixed ? mine.why : says}</span>
                    </label>
                  );
                })}
              </div>
            </section>
          ))}
          <section className="card row">
            <button className="btn primary" disabled={busy || !changed.length} onClick={() => setConfirm(true)}>Save {ROLE_LABEL[role]}</button>
            <button className="btn" disabled={!changed.length} onClick={() => setDraft({})}>Undo changes</button>
            <span className="small muted">{changed.length ? `${changed.length} ${changed.length === 1 ? 'change' : 'changes'} not saved yet.` : info.choices ? 'Nothing changed.' : `Everything is fixed for ${ROLE_LABEL[role]}.`}</span>
          </section>
        </div>
      </div>
      {confirm && (
        <Modal title={`Change what ${ROLE_LABEL[role]} can do?`} onClose={() => setConfirm(false)}>
          <p className="small" style={{ margin: 0 }}>This changes access for <b>{people(info.people)}</b> straight away and is kept in the audit log.</p>
          <table className="list"><tbody>{changed.map((c) => (
            <tr key={c.key}><td><b>{c.label}</b><div className="tiny muted">{c.options.find((o) => o.value === draft[c.key])?.says}</div></td><td className="small" style={{ whiteSpace: 'nowrap' }}>{labelOf(c, c.byRole[role].value)} → <b>{labelOf(c, draft[c.key])}</b></td></tr>
          ))}</tbody></table>
          {changed.some((c) => c.key === 'approveOwn' && draft[c.key] === 'yes') && <div className="flash warn">Approving their own entries removes the second check for {ROLE_LABEL[role]}. A date typed wrong would go straight onto the binder. The audit pack marks each such record.</div>}
          {changed.some((c) => c.key === 'approveSelf' && draft[c.key] === 'yes') && <div className="flash warn">{ROLE_LABEL[role]} will be able to approve records about themselves, such as their own medical. The audit log and audit pack mark each such record.</div>}
          <div className="row"><button className="btn primary" disabled={busy} onClick={save}>Yes, save</button><button className="btn" onClick={() => setConfirm(false)}>Cancel</button></div>
        </Modal>
      )}
    </>
  );
}
