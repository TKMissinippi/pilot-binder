import { useState } from 'react';
import { api, type Role } from '../api';
import { Flash, Loading, Modal, ROLE_LABEL, useAction, useLoad } from '../ui';
import { Ico, people, SaveBar, useUnsaved } from './adminKit';

interface Option { value: string; label: string; says: string }
interface Rule { key: string; area: string; label: string; options: Option[]; byRole: Record<Role, { value: string; def: string; choices: string[]; why: string | null }> }
interface Page { areas: string[]; roles: { role: Role; people: number; choices: number }[]; rules: Rule[] }

/** What each kind of access can do. One access at a time: set its levels, then save. Rules with a
 *  lock are fixed (the server refuses to change them), and every rule says what its level means. */
export function AccessLevels() {
  const d = useLoad(() => api.get<Page>('/access-levels'));
  const [role, setRole] = useState<Role>('chief_pilot');
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [confirm, setConfirm] = useState(false);
  const [flash, setFlash] = useState<string | null>(null);
  const { busy, err, run } = useAction();
  const dirty = !!d.data?.rules.some((r) => draft[r.key] != null && draft[r.key] !== r.byRole[role].value);
  useUnsaved(dirty);
  if (!d.data) return <Loading error={d.error} />;
  const { roles, rules, areas } = d.data;
  const info = roles.find((r) => r.role === role)!;
  const changed = rules.filter((r) => draft[r.key] != null && draft[r.key] !== r.byRole[role].value);
  const labelOf = (r: Rule, v: string) => r.options.find((o) => o.value === v)?.label ?? v;
  const pick = (r: Role) => { if (r === role) return; if (changed.length) { setFlash(`Save or undo your ${changed.length === 1 ? 'change' : 'changes'} to ${ROLE_LABEL[role]} first.`); return; } setFlash(null); setRole(r); setDraft({}); };
  async function save() {
    const r = await run(() => api.put<{ changes: unknown[] }>(`/access-levels/${role}`, { values: Object.fromEntries(changed.map((c) => [c.key, draft[c.key]])) }));
    setConfirm(false);
    if (r) { setFlash(`${ROLE_LABEL[role]} saved. It applies now.`); setDraft({}); d.reload(); }
  }
  // Admin, Staff (anyone with a binder: pilots, medics, mechanics...) and Auditor are what they are (an admin has one choice); Chief Pilot and Training Captain are the office's to shape.
  const BUILT_IN: Role[] = ['admin', 'pilot', 'auditor'];
  const group = (builtIn: boolean) => roles.filter((r) => BUILT_IN.includes(r.role) === builtIn);
  const roleButton = (r: Page['roles'][number]) => (
    <button key={r.role} type="button" aria-current={r.role === role ? 'true' : undefined} onClick={() => pick(r.role)}><span>{ROLE_LABEL[r.role]}</span><span>{people(r.people)}</span></button>
  );
  return (
    <>
      <h1>Access levels</h1>
      <Flash msg={flash} onClose={() => setFlash(null)} />
      {err && <div className="flash err">{err}</div>}
      <div className="adm-split">
        <nav className="card adm-side" aria-label="Kinds of access">
          <h3>You can change</h3>{group(false).map(roleButton)}
          <h3>Built in</h3>{group(true).map(roleButton)}
        </nav>
        <label className="adm-side-pick"><select className="adm-select" aria-label="Kind of access" value={role} onChange={(e) => pick(e.target.value as Role)}>{roles.map((r) => <option key={r.role} value={r.role}>{ROLE_LABEL[r.role]}</option>)}</select></label>
        <div className="col" style={{ gap: 20, minWidth: 0 }}>
          {!info.choices && <div className="adm-note">{ROLE_LABEL[role]} is built in and can't be changed.</div>}
          {areas.map((area) => (
            <section className="card adm-card" key={area}>
              <h2>{area}</h2>
              {rules.filter((r) => r.area === area).map((r) => {
                const mine = r.byRole[role];
                const value = draft[r.key] ?? mine.value;
                const says = r.options.find((o) => o.value === value)?.says ?? '';
                return (
                  <div className="adm-rule" key={r.key} data-rule={r.key}>
                    <span><b id={`rule-${r.key}`}>{r.label}</b><span className="sub">{says}</span></span>
                    {mine.choices.length === 0
                      ? <div className="level-fixed" title={mine.why ?? undefined}><span>{labelOf(r, value)}</span><Ico d="lock" size={16} /><span className="sr-only">Fixed</span></div>
                      : <select className={`adm-select${value !== mine.value ? ' changed' : ''}`} aria-labelledby={`rule-${r.key}`} title={says} value={value} onChange={(e) => setDraft({ ...draft, [r.key]: e.target.value })}>
                        {r.options.filter((o) => mine.choices.includes(o.value)).map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                      </select>}
                  </div>
                );
              })}
            </section>
          ))}
          {changed.length > 0 && (
            <SaveBar text={`${changed.length} ${changed.length === 1 ? 'change' : 'changes'} not saved`}>
              <button className="btn" onClick={() => setDraft({})}>Undo</button>
              <button className="btn primary" disabled={busy} onClick={() => setConfirm(true)}>Save {ROLE_LABEL[role]}</button>
            </SaveBar>
          )}
        </div>
      </div>
      {confirm && (
        <Modal title={`Change what ${ROLE_LABEL[role]} can do?`} onClose={() => setConfirm(false)}>
          <p className="small" style={{ margin: 0 }}>This changes access for <b>{people(info.people)}</b> right away.</p>
          <div className="adm-lines">{changed.map((c) => (
            <div key={c.key} className="adm-line"><span><b>{c.label}</b><span className="sub">{c.options.find((o) => o.value === draft[c.key])?.says}</span></span><span className="small">{labelOf(c, c.byRole[role].value)} → <b>{labelOf(c, draft[c.key])}</b></span></div>
          ))}</div>
          {changed.some((c) => c.key === 'approveOwn' && draft[c.key] === 'yes') && <div className="flash warn">Approving their own entries removes the second check for {ROLE_LABEL[role]}. A date typed wrong would go straight onto the binder. The audit pack marks each such record.</div>}
          {changed.some((c) => c.key === 'approveSelf' && draft[c.key] === 'yes') && <div className="flash warn">{ROLE_LABEL[role]} will be able to approve records about themselves, such as their own medical. The audit log and audit pack mark each such record.</div>}
          <div className="row"><button className="btn primary" disabled={busy} onClick={save}>Yes, save</button><button className="btn" onClick={() => setConfirm(false)}>Cancel</button></div>
        </Modal>
      )}
    </>
  );
}
