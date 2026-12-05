// Validity rules (reviews/2026-12-05-tag-requirements-design.md, screen 3): how long each item lasts. Fixed rules
// can be used and tested but not changed. Company rules are named, edited, duplicated and tested on a date with the
// real engine. Changing a rule in use never changes an approved record: new records use it, and a tick queues the
// recalculated dates as corrections for someone to approve.
import { useEffect, useState } from 'react';
import { api } from '../api';
import { Flash, Loading, Modal, fmt, useAction, useLoad } from '../ui';
import type { ExpiryCalc, ValidityRule } from '../types';

type Form = { name: string; countsFrom: 'completion' | 'issue'; n: number; unit: 'months' | 'years' | 'days'; ends: 'end_of_month' | 'same_day'; windowDays: number | null; lapseMonths: number };
const blank: Form = { name: '', countsFrom: 'completion', n: 12, unit: 'months', ends: 'end_of_month', windowDays: null, lapseMonths: 24 };
const formOf = (r: ValidityRule): Form => ({ name: r.name, countsFrom: r.countsFrom, n: r.n ?? 12, unit: r.unit ?? 'months', ends: r.ends ?? 'end_of_month', windowDays: r.windowDays, lapseMonths: r.lapseMonths });

export function ValidityRules() {
  const rules = useLoad(() => api.get<ValidityRule[]>('/validity-rules'));
  const [selId, setSelId] = useState<number | 'new' | null>(null);
  const [flash, setFlash] = useState<string | null>(null);
  if (!rules.data) return <Loading error={rules.error} />;
  const sel = selId === 'new' ? null : rules.data.find((r) => r.id === selId) ?? rules.data[0];
  const fixed = rules.data.filter((r) => r.fixed), company = rules.data.filter((r) => !r.fixed);
  const pick = (r: ValidityRule) => (
    <button key={r.id} onClick={() => setSelId(r.id)} aria-current={sel?.id === r.id && selId !== 'new' ? 'true' : undefined} data-testid="rule-pick"
      style={{ display: 'flex', width: '100%', justifyContent: 'space-between', gap: 8, minHeight: 36, padding: '6px 10px', border: 0, borderRadius: 8, cursor: 'pointer', fontSize: 13, textAlign: 'left',
        background: sel?.id === r.id && selId !== 'new' ? '#E6EEFB' : 'transparent', fontWeight: sel?.id === r.id && selId !== 'new' ? 600 : 400, color: 'var(--ink)', alignItems: 'center' }}>
      <span>{r.name}</span><span className="tiny muted">{r.items}</span>
    </button>
  );
  return (
    <>
      <div className="row between">
        <div><h1>Validity rules</h1><div className="muted small">How long each licence, certificate or training item lasts. Pick a rule to see it, test it on a date, or change it.</div></div>
        <button className="btn primary" onClick={() => setSelId('new')}>New company rule</button>
      </div>
      <Flash msg={flash} onClose={() => setFlash(null)} />
      <div className="row" style={{ alignItems: 'flex-start', gap: 16, flexWrap: 'wrap' }}>
        <section className="card col" style={{ flex: '1 1 240px', maxWidth: 320, gap: 2 }}>
          <div className="tiny muted" style={{ padding: '4px 10px' }}>Fixed (used, not changed)</div>
          {fixed.map(pick)}
          <div className="tiny muted" style={{ padding: '12px 10px 4px' }}>Company rules</div>
          {company.map(pick)}
          <div className="tiny muted" style={{ padding: '8px 10px' }}>The number is how many items use the rule.</div>
        </section>
        <RulePanel key={selId === 'new' ? 'new' : sel?.id} rule={selId === 'new' ? null : sel ?? null} all={rules.data}
          onSaved={(m, id) => { setFlash(m); rules.reload(); if (id) setSelId(id); }} />
      </div>
    </>
  );
}

function RulePanel({ rule, all, onSaved }: { rule: ValidityRule | null; all: ValidityRule[]; onSaved: (m: string, id?: number) => void }) {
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
      if (r) onSaved(`"${r.name}" made. Point items at it from Licences, certificates and training.`, r.id);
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
    if (await run(() => api.del(`/validity-rules/${rule!.id}`))) onSaved(`"${rule!.name}" deleted.`, all.find((x) => x.id !== rule!.id)?.id);
  }
  const num = (v: string) => (v === '' ? 0 : Number(v));
  return (
    <section className="card col" style={{ flex: '3 1 480px', gap: 12 }} data-testid="rule-panel">
      <div className="row between" style={{ alignItems: 'flex-start' }}>
        <div><h2 style={{ margin: 0 }}>{rule ? rule.name : 'New company rule'}</h2>
          {rule && <div className="small muted">{rule.fixed ? 'Fixed rule. ' : ''}Used by {rule.items} {rule.items === 1 ? 'item' : 'items'} and {rule.records} approved {rule.records === 1 ? 'record' : 'records'}.</div>}</div>
        {rule && !rule.fixed && <div className="row" style={{ gap: 8 }}><button className="btn" disabled={busy} onClick={duplicate}>Duplicate</button>
          <button className="btn" disabled={busy || rule.items > 0} title={rule.items ? 'Items use this rule. Duplicate it and point them at the copy first.' : undefined} onClick={remove}>Delete</button></div>}
      </div>
      {err && <div className="flash err">{err}</div>}
      {rule?.fixed ? <p className="small" style={{ margin: 0 }}>{rule.sentence}</p> : (
        <>
          <label className="field"><span>Name</span><input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="e.g. 24 months, to the end of the month" /></label>
          <div className="split">
            <label className="field"><span>Counts from</span><select value={f.countsFrom} onChange={(e) => setF({ ...f, countsFrom: e.target.value as Form['countsFrom'] })}><option value="completion">The completion date</option><option value="issue">The issue date on the document</option></select></label>
            <label className="field"><span>Lasts</span><input type="number" min={1} value={f.n} onChange={(e) => setF({ ...f, n: num(e.target.value) })} /></label>
            <label className="field"><span>Unit</span><select value={f.unit} onChange={(e) => setF({ ...f, unit: e.target.value as Form['unit'] })}><option value="months">Months</option><option value="years">Years</option><option value="days">Days</option></select></label>
            <label className="field"><span>Ends</span><select value={f.ends} onChange={(e) => setF({ ...f, ends: e.target.value as Form['ends'] })}><option value="end_of_month">At the end of the month (expires on the 1st of the next)</option><option value="same_day">To the day</option></select></label>
          </div>
          <div className="split">
            <label className="field"><span>Early renewal keeps the anniversary within <span className="hint">days before expiry; 0 is off</span></span>
              <select value={f.windowDays == null ? 'settings' : 'own'} onChange={(e) => setF({ ...f, windowDays: e.target.value === 'settings' ? null : 90 })}><option value="settings">The window in Settings</option><option value="own">A number of days for this rule</option></select></label>
            {f.windowDays != null && <label className="field"><span>Days</span><input type="number" min={0} max={365} value={f.windowDays} onChange={(e) => setF({ ...f, windowDays: num(e.target.value) })} /></label>}
            <label className="field"><span>Initial course needed after a lapse of <span className="hint">months; 0 is off</span></span><input type="number" min={0} max={240} value={f.lapseMonths} onChange={(e) => setF({ ...f, lapseMonths: num(e.target.value) })} /></label>
          </div>
          {rule && <div className="small muted">Now: {rule.sentence}</div>}
          <div className="row">
            <button className="btn primary" disabled={busy || !dirty || !f.name.trim() || !f.n} onClick={() => (rule && rule.items ? setConfirm(true) : save())}>{rule ? 'Save rule' : 'Make rule'}</button>
          </div>
        </>
      )}
      <Tester rule={rule} form={editable ? f : null} />
      {confirm && rule && (
        <Modal title="Change a rule in use" onClose={() => setConfirm(false)}>
          <p className="small" style={{ margin: 0 }}>"{rule.name}" is used by <b>{rule.items} {rule.items === 1 ? 'item' : 'items'}</b> and <b>{rule.records} approved {rule.records === 1 ? 'record' : 'records'}</b>. Approved records keep their dates. New records use the changed rule.</p>
          <label className="check small"><input type="checkbox" checked={recalc} onChange={(e) => setRecalc(e.target.checked)} /> Also work out each pilot's current date again, and queue any that change in the approval queue for someone to approve</label>
          <div className="row"><button className="btn primary" disabled={busy} onClick={save}>{busy ? 'Saving…' : 'Save rule'}</button><button className="btn" onClick={() => setConfirm(false)}>Cancel</button></div>
        </Modal>
      )}
    </section>
  );
}

/** Test a date: the real engine, with the rule as saved, or as it is being edited. */
function Tester({ rule, form }: { rule: ValidityRule | null; form: Form | null }) {
  const today = new Date().toISOString().slice(0, 10);
  const [t, setT] = useState({ completedOn: today, previousExpiry: '', documentExpiry: '', dob: '1985-06-15', licenceType: 'CPL' });
  const [out, setOut] = useState<{ r?: ExpiryCalc; err?: string } | null>(null);
  const kind = rule?.fixed ?? 'recurrent';
  useEffect(() => {
    const h = setTimeout(() => {
      const body: Record<string, unknown> = { completedOn: t.completedOn || null, previousExpiry: t.previousExpiry || null, documentExpiry: t.documentExpiry || null, dob: t.dob || null, licenceType: t.licenceType };
      if (form && (!rule || !rule.fixed)) { if (!form.n) return; body.rule = { ...form, name: form.name || 'Unsaved', n: Number(form.n), lapseMonths: Number(form.lapseMonths) }; }
      else if (rule) body.ruleId = rule.id;
      api.post<ExpiryCalc>('/validity-rules/test', body).then((r) => setOut({ r }), (e) => setOut({ err: (e as Error).message }));
    }, 250);
    return () => clearTimeout(h);
  }, [JSON.stringify(t), JSON.stringify(form), rule?.id]);
  return (
    <div className="card col" style={{ gap: 8, background: 'var(--soft)' }} data-testid="rule-tester">
      <h3 style={{ margin: 0 }}>Test a date</h3>
      <div className="split">
        {kind !== 'document' && <label className="field"><span>{kind === 'medical' ? 'Exam date' : form?.countsFrom === 'issue' ? 'Issue date' : 'Completion date'}</span><input type="date" value={t.completedOn} onChange={(e) => setT({ ...t, completedOn: e.target.value })} /></label>}
        {kind === 'recurrent' && <label className="field"><span>Current expiry <span className="hint">optional</span></span><input type="date" value={t.previousExpiry} onChange={(e) => setT({ ...t, previousExpiry: e.target.value })} /></label>}
        {kind === 'document' && <label className="field"><span>Expiry printed on the document</span><input type="date" value={t.documentExpiry} onChange={(e) => setT({ ...t, documentExpiry: e.target.value })} /></label>}
        {kind === 'medical' && <><label className="field"><span>Date of birth</span><input type="date" value={t.dob} onChange={(e) => setT({ ...t, dob: e.target.value })} /></label>
          <label className="field"><span>Licence</span><select value={t.licenceType} onChange={(e) => setT({ ...t, licenceType: e.target.value })}>{['ATPL', 'CPL', 'MPL', 'PPL'].map((l) => <option key={l}>{l}</option>)}</select></label></>}
      </div>
      {out?.err && <div className="small warn-text">{out.err}</div>}
      {out?.r && (
        <div data-testid="tester-result">
          <div><b>{out.r.expiresOn ? `Expires ${fmt(out.r.expiresOn)}` : 'No expiry date'}</b>{out.r.needsReview ? <span className="small warn-text"> · needs a check by the approver</span> : null}</div>
          <ol className="small" style={{ margin: '6px 0 0', paddingLeft: 20 }}>{out.r.steps.map((s, i) => <li key={i}>{s}</li>)}</ol>
        </div>
      )}
    </div>
  );
}
