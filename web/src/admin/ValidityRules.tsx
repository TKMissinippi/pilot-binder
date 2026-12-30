// Validity rules (reviews/2026-12-05-tag-requirements-design.md, screen 3): how long each item lasts. Fixed rules
// can be used and tested but not changed. Company rules are named, edited, duplicated and tested on a date with the
// real engine. Changing a rule in use never changes an approved record: new records use it, and a tick queues the
// recalculated dates as corrections for someone to approve.
import { useEffect, useState } from 'react';
import { api } from '../api';
import { Loading, Modal, fmt, todayIso, useAction, useLoad } from '../ui';
import { leave, Said, useUnsaved } from './adminKit';
import type { ExpiryCalc, ValidityRule } from '../types';

type Form = { name: string; countsFrom: 'completion' | 'issue'; n: number | ''; unit: 'months' | 'years' | 'days'; ends: 'end_of_month' | 'same_day'; windowDays: number | '' | null; lapseMonths: number | '' };
const blank: Form = { name: '', countsFrom: 'completion', n: 12, unit: 'months', ends: 'end_of_month', windowDays: null, lapseMonths: 24 };
const formOf = (r: ValidityRule): Form => ({ name: r.name, countsFrom: r.countsFrom, n: r.n ?? 12, unit: r.unit ?? 'months', ends: r.ends ?? 'end_of_month', windowDays: r.windowDays, lapseMonths: r.lapseMonths });

export function ValidityRules() {
  const rules = useLoad(() => api.get<ValidityRule[]>('/validity-rules'));
  const [selId, setSelId] = useState<number | 'new' | null>(null);
  const [flash, setFlash] = useState<string | null>(null);
  if (!rules.data) return <Loading error={rules.error} />;
  const sel = selId === 'new' ? null : rules.data.find((r) => r.id === selId) ?? rules.data.find((r) => !r.fixed) ?? rules.data[0];
  const fixed = rules.data.filter((r) => r.fixed), company = rules.data.filter((r) => !r.fixed);
  // Another rule, or a new one: asks first when this one has changes not saved.
  const choose = (id: number | 'new') => { if (id !== (selId === 'new' ? 'new' : sel?.id)) leave(() => { setSelId(id); setFlash(null); }); };
  const on = (r: ValidityRule) => sel?.id === r.id && selId !== 'new';
  const pick = (r: ValidityRule) => <button key={r.id} onClick={() => choose(r.id)} aria-current={on(r) ? 'true' : undefined} data-testid="rule-pick"><span>{r.name}</span><span>{r.items}</span></button>;
  return (
    <>
      <div className="row between">
        <h1>Validity rules</h1>
        <button className="btn primary" onClick={() => choose('new')}>New company rule</button>
      </div>
      <Said msg={flash} onClose={() => setFlash(null)} />
      <div className="adm-split">
        <nav className="card adm-side" aria-label="Validity rules"><h3>Company rules</h3>{company.map(pick)}<h3>Fixed</h3>{fixed.map(pick)}</nav>
        <label className="adm-side-pick"><select className="adm-select" aria-label="Rule" value={selId === 'new' ? 'new' : sel?.id} onChange={(e) => choose(e.target.value === 'new' ? 'new' : Number(e.target.value))}>
          {selId === 'new' && <option value="new">New company rule</option>}
          <optgroup label="Company rules">{company.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}</optgroup><optgroup label="Fixed">{fixed.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}</optgroup></select></label>
        <RulePanel key={selId === 'new' ? 'new' : sel?.id} rule={selId === 'new' ? null : sel ?? null}
          onSaved={(m, id) => { setFlash(m); rules.reload(); setSelId(id ?? null); }} />
      </div>
    </>
  );
}

function RulePanel({ rule, onSaved }: { rule: ValidityRule | null; onSaved: (m: string, id?: number) => void }) {
  const [f, setF] = useState<Form>(rule && !rule.fixed ? formOf(rule) : blank);
  const [confirm, setConfirm] = useState(false);
  const [recalc, setRecalc] = useState(false);
  const { busy, err, run } = useAction();
  const editable = !rule || !rule.fixed;
  const dirty = !rule || (editable && JSON.stringify(formOf(rule)) !== JSON.stringify(f));
  async function save() {
    const body = { ...f, name: f.name.trim(), n: Number(f.n), lapseMonths: Number(f.lapseMonths), windowDays: f.windowDays == null ? null : Number(f.windowDays) };
    if (!rule) {
      const r = await run(() => api.post<ValidityRule>('/validity-rules', body));
      if (r) onSaved(`"${r.name}" made. Choose it on an item under Items.`, r.id);
      return;
    }
    const r = await run(() => api.put<ValidityRule & { queued: number }>(`/validity-rules/${rule.id}`, { ...body, recalc }));
    if (r) { setConfirm(false); onSaved(`"${r.name}" saved. Approved records keep their dates.${r.queued ? ` ${r.queued} recalculated ${r.queued === 1 ? 'date is' : 'dates are'} waiting in the approval queue.` : ''}`, r.id); }
  }
  async function duplicate() {
    const r = await run(() => api.post<ValidityRule>(`/validity-rules/${rule!.id}/duplicate`));
    if (r) onSaved(`Copied as "${r.name}".`, r.id);
  }
  async function remove() {
    if (await run(() => api.del(`/validity-rules/${rule!.id}`))) onSaved(`"${rule!.name}" deleted.`);
  }
  useUnsaved(rule ? dirty : !!f.name.trim());
  const num = (v: string) => (v === '' ? '' : Number(v));
  const ready = !!f.name.trim() && !!f.n && f.lapseMonths !== '' && f.windowDays !== '';
  return (
    <section className="card adm-card" data-testid="rule-panel">
      <div className="adm-head">
        <div><h2>{rule ? rule.name : 'New company rule'}</h2>
          {rule && <div className="small muted">{rule.fixed ? 'Fixed rule. ' : ''}Used by {rule.items} {rule.items === 1 ? 'item' : 'items'} and {rule.records} approved {rule.records === 1 ? 'record' : 'records'}</div>}</div>
        {rule && !rule.fixed && <div className="row" style={{ gap: 2 }}><button className="adm-quiet" disabled={busy} onClick={duplicate}>Duplicate</button>
          <button className="adm-quiet bad" disabled={busy || rule.items > 0} title={rule.items ? 'Items use this rule. Point them at another one first.' : undefined} onClick={remove}>Delete</button></div>}
      </div>
      <div className="adm-body">
      {err && <div className="flash err">{err}</div>}
      {rule?.fixed ? rule.sentence !== rule.name && <p className="small" style={{ margin: 0 }}>{rule.sentence}</p> : (
        <>
          <label className="field"><span>Name</span><input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="24 months, to the end of the month" /></label>
          <div className="split">
            <div className="split">
              <label className="field"><span>Lasts</span><input type="number" min={1} value={f.n} onChange={(e) => setF({ ...f, n: num(e.target.value) })} /></label>
              <label className="field"><span>Unit</span><select value={f.unit} onChange={(e) => setF({ ...f, unit: e.target.value as Form['unit'] })}><option value="months">Months</option><option value="years">Years</option><option value="days">Days</option></select></label>
            </div>
            <label className="field"><span>Counts from</span><select value={f.countsFrom} onChange={(e) => setF({ ...f, countsFrom: e.target.value as Form['countsFrom'] })}><option value="completion">The completion date</option><option value="issue">The issue date on the document</option></select></label>
            <label className="field"><span>Ends</span><select value={f.ends} onChange={(e) => setF({ ...f, ends: e.target.value as Form['ends'] })}><option value="end_of_month">At the end of the month</option><option value="same_day">To the day</option></select></label>
            <label className="field"><span>Initial course again after a lapse of</span><input type="number" min={0} max={240} value={f.lapseMonths} onChange={(e) => setF({ ...f, lapseMonths: num(e.target.value) })} /><span className="hint">Months. 0 is never.</span></label>
            <label className="field"><span>Early renewal keeps the date</span>
              <select value={f.windowDays == null ? 'settings' : 'own'} onChange={(e) => setF({ ...f, windowDays: e.target.value === 'settings' ? null : 90 })}><option value="settings">As in Admin settings</option><option value="own">Set for this rule</option></select></label>
            {f.windowDays != null && <label className="field"><span>Days before expiry</span><input type="number" min={0} max={365} value={f.windowDays} onChange={(e) => setF({ ...f, windowDays: num(e.target.value) })} /><span className="hint">0 is off.</span></label>}
          </div>
          <div className="row">
            <button className="btn primary" disabled={busy || !dirty || !ready} onClick={() => (rule && rule.items ? setConfirm(true) : save())}>{rule ? 'Save rule' : 'Make rule'}</button>
          </div>
        </>
      )}
      </div>
      <Tester rule={rule} form={editable ? f : null} />
      {confirm && rule && (
        <Modal title="Change a rule in use" onClose={() => setConfirm(false)}>
          <p className="small" style={{ margin: 0 }}>"{rule.name}" is used by <b>{rule.items} {rule.items === 1 ? 'item' : 'items'}</b> and <b>{rule.records} approved {rule.records === 1 ? 'record' : 'records'}</b>. Approved records keep their dates. New records use the changed rule.</p>
          <label className="check small"><input type="checkbox" checked={recalc} onChange={(e) => setRecalc(e.target.checked)} /> Also work out current records again (needs approval)</label>
          <div className="row"><button className="btn primary" disabled={busy} onClick={save}>{busy ? 'Saving…' : 'Save rule'}</button><button className="btn" onClick={() => setConfirm(false)}>Cancel</button></div>
        </Modal>
      )}
    </section>
  );
}

/** Test a date: the real engine, with the rule as saved, or as it is being edited. */
function Tester({ rule, form }: { rule: ValidityRule | null; form: Form | null }) {
  const today = todayIso();
  const [t, setT] = useState({ completedOn: today, previousExpiry: '', documentExpiry: '', dob: '1985-06-15', licenceType: 'CPL' });
  const [out, setOut] = useState<{ r?: ExpiryCalc; err?: string } | null>(null);
  const kind = rule?.fixed ?? 'recurrent';
  useEffect(() => {
    const h = setTimeout(() => {
      const body: Record<string, unknown> = { completedOn: t.completedOn || null, previousExpiry: t.previousExpiry || null, documentExpiry: t.documentExpiry || null, dob: t.dob || null, licenceType: t.licenceType };
      if (form && (!rule || !rule.fixed)) { if (!form.n || form.lapseMonths === '' || form.windowDays === '') return setOut(null); body.rule = { ...form, name: form.name || 'Unsaved', n: Number(form.n), lapseMonths: Number(form.lapseMonths) }; }
      else if (rule) body.ruleId = rule.id;
      api.post<ExpiryCalc>('/validity-rules/test', body).then((r) => setOut({ r }), (e) => setOut({ err: (e as Error).message }));
    }, 250);
    return () => clearTimeout(h);
  }, [JSON.stringify(t), JSON.stringify(form), rule?.id]);
  return (
    <div className="adm-test" data-testid="rule-tester">
      <h3>Test a date</h3>
      <div className="split">
        {kind !== 'document' && <label className="field"><span>{kind === 'medical' ? 'Exam date' : form?.countsFrom === 'issue' ? 'Issue date' : 'Completion date'}</span><input type="date" value={t.completedOn} onChange={(e) => setT({ ...t, completedOn: e.target.value })} /></label>}
        {kind === 'recurrent' && <label className="field"><span>Current expiry <span className="hint">optional</span></span><input type="date" value={t.previousExpiry} onChange={(e) => setT({ ...t, previousExpiry: e.target.value })} /></label>}
        {kind === 'document' && <label className="field"><span>Expiry printed on the document</span><input type="date" value={t.documentExpiry} onChange={(e) => setT({ ...t, documentExpiry: e.target.value })} /></label>}
        {kind === 'medical' && <><label className="field"><span>Date of birth</span><input type="date" value={t.dob} onChange={(e) => setT({ ...t, dob: e.target.value })} /></label>
          <label className="field"><span>Licence</span><select value={t.licenceType} onChange={(e) => setT({ ...t, licenceType: e.target.value })}>{['ATPL', 'CPL', 'MPL', 'PPL'].map((l) => <option key={l}>{l}</option>)}</select></label></>}
      </div>
      {out?.err && <div className="small warn-text">{out.err}</div>}
      {out?.r && (
        <div className="adm-answer" data-testid="tester-result">
          <div><b>{out.r.expiresOn ? `Expires ${fmt(out.r.expiresOn)}` : 'No expiry date'}</b>{out.r.needsReview ? <span className="small warn-text"> · the approver checks it</span> : null}</div>
          <ol className="small" style={{ margin: 0, paddingLeft: 20 }}>{out.r.steps.map((s, i) => <li key={i}>{s}</li>)}</ol>
        </div>
      )}
    </div>
  );
}
