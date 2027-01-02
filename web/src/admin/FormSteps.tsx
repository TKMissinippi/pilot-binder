// A form's sign-off steps in the editor: who signs, in order, and who sees completed forms (FormEditor.tsx).
import type { TagInfo, Who, Workflow } from '../types';
import type { Person } from './formEdit';

const SIGN_ROLES: [string, string][] = [['admin', 'Admin'], ['chief_pilot', 'Chief Pilot'], ['training_captain', 'Training Captain']];
const VIEW_ROLES: [string, string][] = [['chief_pilot', 'Chief Pilot'], ['training_captain', 'Training Captain'], ['auditor', 'Auditor']];
const emptyWho = (): Who => ({ roles: [], tags: [], users: [], candidate: false, outside: false });
export const defaultWorkflow = (): Workflow => ({ steps: [{ name: 'Examiner', who: { roles: ['admin', 'chief_pilot', 'training_captain'], tags: [], users: [] } }], view: { roles: ['admin', 'training_captain'], tags: [], users: [] }, rules: { notAboutSelf: true, differentPeople: true } });

/** The form's steps in order, who signs each, who sees completed forms, and the safety rules. When a step moves or is
 *  removed, `stepNow` says where each step is now, so its boxes go with it (a removed step's go to the one before). */
export function StepsEditor({ wf, links, tags, people, onChange }: { wf: Workflow; /** Emailed signing links are on. */ links: boolean; tags: TagInfo[]; people: Person[]; onChange: (w: Workflow, stepNow?: (n: number) => number) => void }) {
  const setStep = (i: number, p: Partial<Workflow['steps'][number]>) => onChange({ ...wf, steps: wf.steps.map((x, k) => (k === i ? { ...x, ...p } : x)) });
  const move = (i: number, d: -1 | 1) => { const s = [...wf.steps]; [s[i], s[i + d]] = [s[i + d], s[i]]; onChange({ ...wf, steps: s }, (n) => (n === i ? i + d : n === i + d ? i : n)); };
  // The first step is always the office's: the pilot or an outside person can't start a form.
  const staff = (i: number) => !wf.steps[i]?.who.candidate && !wf.steps[i]?.who.outside;
  return (
    <>
      <ol className="fe-steps">
        {wf.steps.map((st, i) => (
          <li key={i} role="group" aria-label={`Step ${i + 1}`}>
            <i aria-hidden="true">{i + 1}</i>
            <div className="fe-step">
              <div className="fe-step-top">
                <input className="cf-search" aria-label={`Name of step ${i + 1}`} value={st.name} maxLength={60} onChange={(e) => setStep(i, { name: e.target.value })} placeholder="Chief Pilot countersign" />
                {wf.steps.length > 1 && <>
                  <button className="btn small" aria-label="Move step up" disabled={i === 0 || (i === 1 && !staff(1))} onClick={() => move(i, -1)}>↑</button>
                  <button className="btn small" aria-label="Move step down" disabled={i === wf.steps.length - 1 || (i === 0 && !staff(1))} onClick={() => move(i, 1)}>↓</button>
                  <button className="btn small danger" disabled={i === 0 && !staff(1)} onClick={() => onChange({ ...wf, steps: wf.steps.filter((_, k) => k !== i) }, (n) => (n >= i ? Math.max(0, n - 1) : n))}>Remove</button></>}
              </div>
              {i > 0 && (
                <div className="fe-kind" role="radiogroup" aria-label={`Step ${i + 1}: who signs`}>
                  <label className="cf-tick"><input type="radio" name={`kind-${i}`} checked={!st.who.outside && !st.who.candidate} onChange={() => setStep(i, { who: { ...emptyWho() } })} />Staff</label>
                  <label className="cf-tick"><input type="radio" name={`kind-${i}`} checked={!!st.who.candidate} onChange={() => setStep(i, { who: { ...emptyWho(), candidate: true } })} />The pilot, in their app</label>
                  <label className="cf-tick"><input type="radio" name={`kind-${i}`} checked={!!st.who.outside} onChange={() => setStep(i, { who: { ...emptyWho(), outside: true } })} />Someone without a login</label>
                </div>
              )}
              {st.who.outside ? <p className="cf-p small muted">{links ? 'Signs from an emailed link, or in person on the tablet.' : 'Signs in person, on the tablet.'}</p>
                : !st.who.candidate && <WhoPicker label="Signed by" who={st.who} roles={SIGN_ROLES} tags={tags} people={people} onChange={(who) => setStep(i, { who })} />}
            </div>
          </li>
        ))}
      </ol>
      {wf.steps.length < 5 && <div><button className="btn small" onClick={() => onChange({ ...wf, steps: [...wf.steps, { name: wf.steps.length === 1 ? 'Chief Pilot countersign' : `Step ${wf.steps.length + 1}`, who: emptyWho() }] })}>Add a step</button></div>}
      <div className="fe-rules">
        <label className="check"><input type="checkbox" checked={wf.rules.notAboutSelf} onChange={(e) => onChange({ ...wf, rules: { ...wf.rules, notAboutSelf: e.target.checked } })} /> Nobody signs a form about themselves</label>
        <label className="check"><input type="checkbox" checked={wf.rules.differentPeople} onChange={(e) => onChange({ ...wf, rules: { ...wf.rules, differentPeople: e.target.checked } })} /> Each step is signed by a different person</label>
      </div>
      <div className="fe-seen" role="group" aria-label="Who sees completed forms">
        <h2>Who sees completed forms</h2>
        <WhoPicker label="Seen by" who={wf.view} roles={VIEW_ROLES} always="Admin" tags={tags} people={people} onChange={(view) => onChange({ ...wf, view })} />
      </div>
    </>
  );
}

/** Who may sign or see: kinds of access as chips to tick, and tags or people added from one list. */
function WhoPicker({ label, who, roles, always, tags, people, onChange }: { label: string; who: Who; roles: [string, string][]; always?: string; tags: TagInfo[]; people: Person[]; onChange: (w: Who) => void }) {
  const toggle = (r: string) => onChange({ ...who, roles: who.roles.includes(r) ? who.roles.filter((x) => x !== r) : [...who.roles, r] });
  const tagName = (id: number) => tags.find((x) => x.id === id)?.name ?? `Tag ${id}`;
  const personName = (id: number) => people.find((x) => x.id === id)?.name ?? `Person ${id}`;
  const add = (v: string) => {
    const id = Number(v.slice(1)); if (!id) return;
    onChange(v[0] === 't' ? { ...who, tags: [...who.tags, id] } : { ...who, users: [...who.users, id] });
  };
  return (
    <div className="fe-who" role="group" aria-label={label}>
      {always && <span className="cf-tick fixed">{always}</span>}
      {roles.map(([v, l]) => <label key={v} className="cf-tick"><input type="checkbox" checked={who.roles.includes(v)} onChange={() => toggle(v)} />{l}</label>)}
      {who.tags.map((id) => <button type="button" key={`t${id}`} className="cf-tick on" aria-label={`Remove tag ${tagName(id)}`} onClick={() => onChange({ ...who, tags: who.tags.filter((x) => x !== id) })}>{tagName(id)} <span aria-hidden="true">✕</span></button>)}
      {who.users.map((id) => <button type="button" key={`p${id}`} className="cf-tick on" aria-label={`Remove ${personName(id)}`} onClick={() => onChange({ ...who, users: who.users.filter((x) => x !== id) })}>{personName(id)} <span aria-hidden="true">✕</span></button>)}
      <select className="cf-select" aria-label={`${label}: add a person or tag`} value="" onChange={(e) => add(e.target.value)}>
        <option value="">Add a person or tag</option>
        <optgroup label="People">{people.filter((x) => !who.users.includes(x.id)).map((x) => <option key={x.id} value={`p${x.id}`}>{x.name}</option>)}</optgroup>
        <optgroup label="Everyone tagged">{tags.filter((x) => !who.tags.includes(x.id)).map((x) => <option key={x.id} value={`t${x.id}`}>{x.name}</option>)}</optgroup>
      </select>
    </div>
  );
}
