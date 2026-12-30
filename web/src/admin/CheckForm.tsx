import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { api, type Me } from '../api';
import { navigate } from '../router';
import type { Binder, ExpiryCalc, FormField, FormTemplate } from '../types';
import { HowWorkedOut, Loading, Modal, useAction, useLoad, todayIso, fmt, fmtTime } from '../ui';
import { FormPage, GradeButton, answerPatch, signedBoxes, type Who } from './FormPage';
import { checkAnswers, formResult, hasOwnResult, isOffice, parseDate, resultField, resultOf, withImplicitRules, type Problem } from '../../../server/src/lib/formRules';
import { addToOutbox, kitKey, type Kit } from '../offline/vault';
import { Done, Facts, FormIcon, Steps } from './formParts';
import { formDraft } from '../offline/drafts';
import { ImportError, answersOf, holdImport, readFilled, signaturesOf, takeImport, DATE_FIELD, PASS_FIELD, FAIL_FIELD } from '../offline/importPdf';

/** Filling in with no signal (web/src/offline): the forms, the pilot and the blank PDFs come from the iPad's saved
 *  kit, and Validate puts the signed form in the outbox instead of sending it. */
export interface OfflineSource { kit: Kit; pdfs: Record<string, ArrayBuffer> }

/** What is kept on the iPad while a check form is filled in (offline/drafts.ts), so switching apps, the iPad
 *  sleeping or turned off, or the idle sign-out loses nothing. */
type Imported = { name: string; clientId: string; filledAt: string; newer: boolean; found: number; pads: Partial<Record<Who, string>> };
export interface CheckDraft {
  tid: number; version: number; form: string; pilot: string; data: Record<string, unknown>; sigs: Partial<Record<Who, string | null>>;
  pads: Partial<Record<Who, string | null>>; itemId: number | null; completedOn: string; result: 'pass' | 'fail'; asList: boolean; imp: Imported | null;
}

// The same rules the server uses to read a filled form: its own date of the check and its own pass or fail question
// (a choice, or Passed and Failed tick boxes). One copy of the code: server/src/lib/formRules.ts.
export { resultField, resultOf };
export const dateField = (fields: FormField[]) => fields.find((f) => f.type === 'date' && f.bind === 'today' && !isOffice(f));

// Which binder items a form most likely renews, from the words they share ("BE20 PPC" → "BE20 Recurrent Training
// and PPC/PCC"). PPC and PCC are the same check; short filler words don't count.
const STOP = new Set(['and', 'the', 'of', 'for', 'form', 'check', 'training', 'certificate', 'course']);
const words = (s: string) => new Set(s.toLowerCase().replace(/\bpcc\b/g, 'ppc').split(/[^a-z0-9]+/).filter((w) => w.length > 1 && !STOP.has(w)));
export function suggestItems<T extends { name: string; status: string }>(formName: string, items: T[]): T[] {
  const f = words(formName);
  const scored = items.map((i) => {
    const w = words(i.name);
    let n = 0;
    for (const x of f) if (w.has(x)) n++;
    // A check usually renews something that is due, expired or not done yet.
    return { i, n: n ? n + (['missing', 'expired', 'due30', 'due60', 'due90'].includes(i.status) ? 0.5 : 0) : 0 };
  }).filter((x) => x.n > 0).sort((a, b) => b.n - a.n);
  return scored.filter((x) => x.n >= scored[0]?.n - 0.5).slice(0, 3).map((x) => x.i);
}

/** One person's check form. Going straight from one person's form to another's (Continue, or importing a PDF that is
 *  someone else's) starts afresh, so nothing of the first can end up in the second's binder. */
export function CheckForm(p: { me: Me; pilotId: number; offline?: OfflineSource }) { return <CheckFormFor key={p.pilotId} {...p} />; }

/** PPC, line check and ground sign-off forms, filled and signed on a tablet. Pass creates a record for approval. */
function CheckFormFor({ me, pilotId, offline }: { me: Me; pilotId: number; offline?: OfflineSource }) {
  const kit = offline?.kit;
  const t = useLoad(() => (kit ? Promise.resolve({ grades: kit.grades, templates: kit.templates }) : api.get<{ grades: string[]; templates: FormTemplate[] }>('/forms/templates')));
  const b = useLoad(() => {
    const kp = kit?.pilots.find((p) => p.id === pilotId);
    if (kit) return kp ? Promise.resolve(kp.binder) : Promise.reject(new Error('This pilot is not in the forms saved on this iPad.'));
    return api.get<Binder>(`/pilots/${pilotId}`);
  });
  const back = kit ? '/offline' : `/pilots/${pilotId}`;
  const [tid, setTid] = useState<number | null>(null);
  const [data, setData] = useState<Record<string, unknown>>({});
  const [itemId, setItemId] = useState<number | null>(null);
  const [completedOn, setCompletedOn] = useState(todayIso());
  const [result, setResult] = useState<'pass' | 'fail'>('pass');
  const examiner = useRef<SignatureHandle>(null);
  const candidate = useRef<SignatureHandle>(null);
  const { busy, err, setErr, run } = useAction();
  const [sigErr, setSigErr] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [calc, setCalc] = useState<ExpiryCalc | null>(null);
  // Filling in on the page: signatures drawn in the form's own boxes, what Validate found, the box to show.
  const [sigs, setSigs] = useState<Partial<Record<Who, string | null>>>({});
  const [problems, setProblems] = useState<Problem[] | null>(null);
  const [focus, setFocus] = useState<{ key: string; n: number } | null>(null);
  const [asList, setAsList] = useState(false);
  // A form filled in outside PTR on a downloaded PDF, imported: its id (so it is filed once), when it was filled in,
  // and the signatures read from boxes that have no place on the page here (shown instead of a pad).
  const [imp, setImp] = useState<Imported | null>(null);
  // Signatures drawn on the pads below the form (not in the form's own boxes), kept with the draft.
  const [pads, setPads] = useState<Partial<Record<Who, string | null>>>({});
  const [padsKey, setPadsKey] = useState(0);
  // The draft kept on this iPad: read once when the screen opens, then saved as the form is filled in.
  const draft = useMemo(() => formDraft<CheckDraft>(kit ? 'offline' : 'online', me.id, pilotId, kit ? kitKey() : null), [me.id, pilotId, !!kit]); // eslint-disable-line react-hooks/exhaustive-deps
  const [ready, setReady] = useState(false);
  const [restored, setRestored] = useState<{ savedAt: string; newer: boolean; signed: boolean } | null>(null);
  const [impBusy, setImpBusy] = useState(false);
  const [impErr, setImpErr] = useState<string | null>(null);
  // Something has been filled in by hand: changing the form asks first.
  const [touched, setTouched] = useState(false);
  const [changing, setChanging] = useState(false);
  // An error from the button above the form is said beside the button below it: bring it into view.
  const problemAt = useRef<HTMLDivElement>(null);
  useEffect(() => { if (err || sigErr) problemAt.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); }, [err, sigErr]);
  const tpl = t.data?.templates.find((x) => x.id === tid) ?? null;
  // When the form has its own date and result questions, those are what gets filed: no second date or result to fill in.
  const df = tpl ? dateField(tpl.fields) : undefined;
  const rf = tpl ? resultField(tpl.fields) : undefined;
  // A form with sign-off steps: this screen fills and signs the first one; later steps' answers come later.
  const steps = tpl?.steps ?? [];
  const multi = steps.length > 1;
  const later = (f?: FormField) => !!f && (f.step ?? 0) > 0;
  const date = df ? (/^\d{4}-\d{2}-\d{2}$/.test(String(data[df.key] ?? '')) ? String(data[df.key]) : '') : completedOn;
  const own = !!tpl && hasOwnResult(tpl.fields);
  const res = own ? formResult(tpl!.fields, data) : result;
  // The real page, when the form came from a PDF and has its boxes placed on it (unless asked for the list instead).
  const onPage = !!tpl?.fromPdf && !asList && tpl.fields.some((f) => f.place && (f.step ?? 0) === 0);
  const sigBox = (who: Who) => tpl?.fields.find((f) => f.type === 'signature' && (f.step ?? 0) === 0 && !!f.place && (f.signer === 'candidate') === (who === 'candidate'));
  const fileTo = itemId ?? tpl?.item_id ?? null;
  useEffect(() => {
    setCalc(null);
    if (!fileTo || !date || res !== 'pass' || kit) return;
    const h = setTimeout(() => { api.post<ExpiryCalc>('/records/preview', { pilotId, itemId: fileTo, completedOn: date }).then(setCalc, () => setCalc(null)); }, 250);
    return () => clearTimeout(h);
  }, [pilotId, fileTo, date, res]);
  // Void and re-sign: the voided form's answers, filled in again on a fresh copy (signatures are not carried over).
  const [resigning, setResigning] = useState<string | null>(null);
  // When the screen opens: a voided form to sign again, a file picked on another pilot's page for this pilot, or
  // else the form this person was filling in for this pilot on this iPad, as they left it. Once only.
  const started = useRef(false);
  useEffect(() => {
    if (!t.data || !b.data || started.current) return;
    started.current = true;
    const k = `pb.resign.${pilotId}`;
    const raw = sessionStorage.getItem(k);
    if (raw) {
      sessionStorage.removeItem(k);
      try {
        const r = JSON.parse(raw) as { templateId: number; answers: Record<string, unknown>; itemId: number | null; completedOn: string | null; result: 'pass' | 'fail' | null; from: string; on: string | null; newer?: boolean };
        if (!t.data.templates.some((x) => x.id === r.templateId)) setResigning(`${r.from} is no longer published, so it could not be opened again. Pick a form below.`);
        else {
          setTid(r.templateId); setData(r.answers ?? {}); setSigs({}); setProblems(null);
          setItemId(r.itemId ?? t.data.templates.find((x) => x.id === r.templateId)?.item_id ?? null);
          if (r.completedOn) setCompletedOn(r.completedOn);
          if (r.result) setResult(r.result);
          setResigning(`The voided form's answers are filled in again${r.on ? ` (check of ${fmt(r.on)})` : ''}. Fix what was wrong, then sign it again.${r.newer ? ' The form has a newer version since, so check every answer.' : ''}`);
        }
      } catch { /* nothing to restore */ }
      setReady(true);
      return;
    }
    const f = kit ? null : takeImport();
    if (f) { void importFile(f).finally(() => setReady(true)); return; }
    void draft.load().then((d) => {
      const x = d && t.data!.templates.find((y) => y.id === d.tid);
      if (d && !x) void draft.clear(); // the form is no longer published, or no longer in the kit
      if (d && x) {
        // A newer version of the form since: the answers come back, the signatures don't (they were for the old one).
        const newer = x.version !== d.version;
        const unsigned = (v: Record<string, unknown>) => Object.fromEntries(Object.entries(v).filter(([key]) => !x.fields.some((y) => y.key === key && y.type === 'signature')));
        setTid(d.tid); setData(newer ? unsigned(d.data) : d.data); setSigs(newer ? {} : d.sigs); setPads(newer ? {} : d.pads);
        setItemId(d.itemId); setCompletedOn(d.completedOn); setResult(d.result); setAsList(d.asList);
        setImp(d.imp ? (newer ? { ...d.imp, newer: true, pads: {} } : d.imp) : null);
        setRestored({ savedAt: d.savedAt, newer, signed: !newer && [...Object.values(d.sigs ?? {}), ...Object.values(d.pads ?? {})].some(Boolean) });
      }
      setReady(true);
    });
  }, [t.data, b.data]); // eslint-disable-line react-hooks/exhaustive-deps
  // Saved a moment after each change, and at once when the iPad switches to another app, sleeps or closes the page.
  const pending = useRef<CheckDraft | null | undefined>(undefined);
  const flush = useRef(() => {});
  flush.current = () => {
    const v = pending.current;
    if (v === undefined) return;
    pending.current = undefined;
    void (v ? draft.save(v) : draft.clear());
  };
  const snapshot: CheckDraft | null = tpl && b.data ? { tid: tpl.id, version: tpl.version, form: tpl.name, pilot: b.data.name, data, sigs, pads, itemId, completedOn, result, asList, imp } : null;
  useEffect(() => {
    if (!ready) return;
    if (done) { pending.current = undefined; void draft.clear(); return; }
    pending.current = snapshot;
    const h = setTimeout(() => flush.current(), 300);
    return () => clearTimeout(h);
  }, [ready, done, tid, data, sigs, pads, itemId, completedOn, result, asList, imp]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const now = () => flush.current();
    const hidden = () => { if (document.visibilityState === 'hidden') now(); };
    document.addEventListener('visibilitychange', hidden);
    window.addEventListener('pagehide', now);
    return () => { document.removeEventListener('visibilitychange', hidden); window.removeEventListener('pagehide', now); now(); };
  }, []);
  /** Start again: the kept answers and signatures are removed, and the form is blank. */
  function startAgain() {
    pending.current = undefined;
    void draft.clear();
    setRestored(null); setPads({}); setPadsKey((n) => n + 1); setImp(null);
    setCompletedOn(todayIso()); setResult('pass'); setAsList(false);
    void pick(null);
  }
  if (!t.data || !b.data || !ready) return <Loading error={t.error ?? b.error} />;
  const items = b.data.sections.flatMap((s) => s.items).filter((i) => i.assignment === 'active');
  const itemName = items.find((i) => i.itemId === fileTo)?.name ?? null;
  const candidateBox = tpl?.fields.find((f) => f.type === 'signature' && f.signer === 'candidate' && (f.step ?? 0) === 0);
  const candidateRequired = !!candidateBox?.required;
  const showCandidate = !multi || !!candidateBox;
  // On the page, a signature box of the form's own replaces the pad below it.
  const padExaminer = !onPage || !sigBox('examiner');
  const padCandidate = showCandidate && (!onPage || !sigBox('candidate'));
  const suggested = tpl && !tpl.item_id ? suggestItems(tpl.name, items) : [];
  // What is still missing, said beside the button instead of leaving it greyed out with no reason.
  const todo = !tpl ? [] : [
    ...(!multi && res === 'pass' && !fileTo ? ['pick the binder item this check renews'] : []),
    ...(!date ? [df ? `fill in “${df.label}”` : 'fill in the date'] : []),
    ...(!res ? [rf ? `answer “${rf.label}”` : own ? 'tick Passed or Failed' : 'choose pass or not passed'] : []),
    ...((empty) => (empty.length > 3 ? [`answer ${empty.length} required questions (marked *)`] : empty.map((f) => `fill in “${f.label}”`)))(
      tpl.fields.filter((f) => (f.step ?? 0) === 0 && f.required && f.type !== 'signature' && f.type !== 'checkbox' && !String(data[f.key] ?? '').trim())),
  ];
  // Picking a form fills in what it can by itself: the pilot's details, the examiner, today's date.
  async function pick(id: number | null) {
    setTid(id); setData({}); setSigs({}); setTouched(false); setErr(null); setSigErr(null); setProblems(null); setImp(null); setPads({}); setPadsKey((n) => n + 1);
    // The form's own item; otherwise suggestions by name, which the examiner confirms (a guess is never filed).
    setItemId(t.data!.templates.find((x) => x.id === id)?.item_id ?? null);
    if (!id) return;
    if (kit) {
      // Saved when the kit was downloaded; "today" is the day it is filled in, not that day.
      const fields = kit.templates.find((x) => x.id === id)?.fields ?? [];
      const v = { ...(kit.prefill[pilotId]?.[id] ?? {}) };
      for (const f of fields) if (f.bind === 'today' && v[f.key]) v[f.key] = todayIso();
      setData((d) => ({ ...v, ...d }));
      return;
    }
    const r = await api.get<{ values: Record<string, string> }>(`/forms/templates/${id}/prefill?pilotId=${pilotId}`).catch(() => null);
    if (r) setData((d) => ({ ...r.values, ...d }));
  }

  /** Reads a form filled in outside PTR (a PDF downloaded from here) into this screen. Nothing is filed until
   *  Validate. A form for another pilot opens that pilot's page with the file. */
  async function importFile(file: File) {
    setImpErr(null); setErr(null); setSigErr(null); setImpBusy(true);
    try {
      const f = await readFilled(file);
      if (f.meta.p !== pilotId) { holdImport(file); navigate(`/pilots/${f.meta.p}/check`); return; }
      const x = t.data!.templates.find((y) => y.id === f.meta.t);
      if (!x) throw new ImportError(`${f.meta.form} is no longer in use, so this file cannot be imported. File the paper copy, or fill in the form again.`);
      const sg = await signaturesOf(f, x.fromPdf ? `/api/forms/templates/${x.id}/blank?version=${x.version}` : null).catch(() => ({} as Record<string, string>));
      const d = answersOf(x.fields, f.raw);
      const page = !!x.fromPdf && x.fields.some((y) => y.place && (y.step ?? 0) === 0);
      const nextSigs: Partial<Record<Who, string>> = {}, pads: Partial<Record<Who, string>> = {};
      for (const [k, png] of Object.entries(sg)) {
        const who = f.meta.sigs[k] ?? 'examiner';
        const box = x.fields.find((y) => y.key === k && y.type === 'signature');
        if (page && box?.place) { d[k] = true; nextSigs[who] ??= png; } else pads[who] ??= png;
      }
      setTid(x.id); setData(d); setSigs(nextSigs); setProblems(null); setAsList(false); setResigning(null);
      setItemId(f.meta.item ?? x.item_id ?? null);
      const dt = typeof f.raw[DATE_FIELD] === 'string' ? parseDate(String(f.raw[DATE_FIELD])) : null;
      if (dt) setCompletedOn(dt);
      if (f.raw[PASS_FIELD] === true && f.raw[FAIL_FIELD] !== true) setResult('pass');
      if (f.raw[FAIL_FIELD] === true && f.raw[PASS_FIELD] !== true) setResult('fail');
      setImp({ name: f.name, clientId: f.meta.c, filledAt: f.filledAt, newer: f.meta.v !== x.version, found: Object.keys(sg).length, pads });
    } catch (e) {
      setImpErr(e instanceof ImportError ? e.message : `This file could not be read: ${(e as Error).message}`);
    } finally { setImpBusy(false); }
  }
  /** A signature from a pad, or the one read from an imported form for that pad. */
  const padSig = (who: Who) => (who === 'candidate' ? imp?.pads.candidate ?? candidate.current?.data() ?? pads.candidate : imp?.pads.examiner ?? examiner.current?.data() ?? pads.examiner) ?? null;

  /** Every rule on the form, the signatures, and what filing needs: what Validate lists. */
  function findProblems(d: Record<string, unknown>, sg: Partial<Record<Who, string | null>>): Problem[] {
    const step0 = tpl!.fields.filter((f) => (f.step ?? 0) === 0).map((f) => (f === rf || f === df ? { ...f, required: true } : f));
    // Signature boxes on the page are signed one by one: each required one is checked with the other rules.
    const boxes = onPage ? signedBoxes(tpl!.fields, 0, d, sg) : {};
    const found = checkAnswers(withImplicitRules(step0), { ...d, ...boxes }, { today: todayIso() });
    const exBox = sigBox('examiner'), caBox = sigBox('candidate');
    const signedBy = (who: Who) => tpl!.fields.some((f) => f.type === 'signature' && (f.signer === 'candidate') === (who === 'candidate') && boxes[f.key]);
    if (!(exBox ? signedBy('examiner') : padSig('examiner')) && !found.some((p) => p.key === exBox?.key)) found.push({ key: exBox?.key ?? '', message: exBox ? 'Sign the form: tap a signature box' : 'Examiner signature: sign it' });
    if (candidateRequired && !(caBox ? signedBy('candidate') : padSig('candidate')) && !found.some((p) => p.key === caBox?.key)) found.push({ key: caBox?.key ?? '', message: `${caBox?.label ?? 'Pilot signature'}: ${b.data!.name} must sign` });
    if (!df && !completedOn) found.push({ key: '', message: 'Fill in the date of the check' });
    if (!multi && (own ? formResult(tpl!.fields, d) : result) === 'pass' && !fileTo) found.push({ key: '', message: 'Pick the binder item this check renews' });
    return found;
  }
  /** Validate: lists and outlines what is wrong; when nothing is, the form is signed and sent at once. */
  async function validate() {
    const found = findProblems(data, sigs);
    setProblems(found);
    if (found.length) { const k = found.find((p) => p.key)?.key; if (k) setFocus({ key: k, n: Date.now() }); return; }
    await submit();
  }
  // After a first Validate, the list keeps itself up to date as boxes are fixed.
  const patch = (p: Record<string, unknown>) => { const d = { ...data, ...p }; setData(d); setTouched(true); if (problems) setProblems(findProblems(d, sigs)); };
  const change = (k: string, v: unknown) => patch(answerPatch(tpl!.fields, k, v));
  const signed = (w: Who, png: string | null, boxes: Record<string, boolean>) => { const sg = { ...sigs, [w]: png }; const d = { ...data, ...boxes }; setSigs(sg); setData(d); setTouched(true); if (problems) setProblems(findProblems(d, sg)); };

  async function submit() {
    const exBox = onPage ? sigBox('examiner') : undefined, caBox = onPage ? sigBox('candidate') : undefined;
    const boxes = onPage ? signedBoxes(tpl!.fields, 0, data, sigs) : {};
    const inBox = (who: Who) => tpl!.fields.some((f) => f.type === 'signature' && (f.signer === 'candidate') === (who === 'candidate') && boxes[f.key]);
    const sig = exBox ? (inBox('examiner') ? sigs.examiner ?? null : null) : padSig('examiner');
    const cand = (caBox ? (inBox('candidate') ? sigs.candidate : null) : padSig('candidate')) ?? null;
    if (!sig) { setSigErr('The examiner has not signed yet'); return; }
    if (candidateRequired && !cand) { setSigErr(`${b.data!.name} has not signed yet`); return; }
    setSigErr(null);
    if (kit) {
      const body = { templateId: tpl!.id, version: tpl!.version, pilotId, itemId: fileTo, ...(df ? {} : { completedOn }), ...(own ? {} : { result }),
        data: { ...data, ...boxes }, examinerSignature: sig, candidateSignature: showCandidate ? cand : null, clientId: crypto.randomUUID(), filledAt: new Date().toISOString() };
      const ok = await run(() => addToOutbox({ body, form: tpl!.name, pilot: b.data!.name, steps }).then(() => true));
      if (ok) setDone(`Signed and saved on this iPad. It sends when you have signal${multi ? `, then waits for ${steps[1]}` : ''}.`);
      return;
    }
    const r = await run(() => api.post<{ recordId: number | null; expiresOn?: string | null; final: boolean; waitingFor: string | null; approved?: boolean }>('/forms/submissions', { templateId: tpl!.id, version: tpl!.version, pilotId, itemId: fileTo,
      ...(df ? {} : { completedOn }), ...(own ? {} : { result }), data: { ...data, ...boxes }, examinerSignature: sig, candidateSignature: showCandidate ? cand : null,
      ...(imp ? { clientId: imp.clientId, filledAt: imp.filledAt, imported: true } : {}) }));
    if (r && !r.final) { setDone(`Signed. Now with ${r.waitingFor}.`); return; }
    if (r) setDone(r.recordId
      ? `Signed. Waiting for approval.${r.expiresOn ? ` New expiry ${fmt(r.expiresOn)}.` : ''}`
      : 'Signed, locked and filed. Not passed, so the expiry was not changed.');
  }

  // Validate's list of what to fix: beside the button, and at the top of the form in full screen.
  const problem = err ?? sigErr;
  const toFix = problems && problems.length > 0 && <div className="fp-problems" role="alert" aria-label="What to fix">
    <b>{problems.length === 1 ? '1 thing to fix' : `${problems.length} things to fix`}</b>
    <ol>{problems.map((p, i) => <li key={i}>{p.key ? <button type="button" className="btn link small" onClick={() => setFocus({ key: p.key, n: Date.now() })}>{p.message}</button> : <span className="small">{p.message}</span>}</li>)}</ol>
  </div>;
  if (done) return <div className="cf"><Done text={done} testid="check-done"><button className="btn primary" onClick={() => navigate(back)}>{kit ? 'Back to offline forms' : 'Back to binder'}</button></Done></div>;

  const step0 = tpl?.fields.filter((f) => (f.step ?? 0) === 0) ?? [];
  const asked = step0.filter((f) => f.required && f.type !== 'signature' && f.type !== 'checkbox' && !f.copyOf && !f.partOf);
  const answered = asked.filter((f) => String(data[f.key] ?? '').trim()).length;
  const errors = new Map((problems ?? []).filter((p) => p.key).map((p) => [p.key, p.message]));
  const sendTo = kit ? 'save' : multi ? `send to ${steps[1]}` : null;
  const atStep = (f: FormField) => <span className="cf-none">At step {(f.step ?? 0) + 1}, {steps[f.step ?? 0]}</span>;
  return (
    <div className="cf col">
      <button className="btn link cf-back" onClick={() => navigate(back)}>‹ {kit ? 'Offline forms' : b.data.name}</button>
      <div className="cf-head">
        <h1>Check form: {b.data.name}</h1>
        {!kit && <div className="row">
          {tpl && !imp && <FillableDownload href={`/api/forms/templates/${tpl.id}/fillable?pilotId=${pilotId}${itemId ? `&itemId=${itemId}` : ''}`} name={`${tpl.name} - ${b.data.name}.pdf`} />}
          <ImportBar busy={impBusy} onFile={(f) => void importFile(f)} />
        </div>}
      </div>
      {resigning && <div className="flash ok" data-testid="resigning">{resigning}</div>}
      {restored && tpl && <div className="flash ok" data-testid="draft-restored">
        <span>Your answers{restored.signed ? ' and signatures' : ''} from {fmtTime(restored.savedAt)} were kept on this {kit ? 'iPad' : 'device'}.{restored.newer && ' The form has changed since: check every answer and sign again.'}</span>
        <button type="button" className="btn small" onClick={startAgain}>Start again</button>
      </div>}
      {impErr && <div className="flash err" role="alert" data-testid="import-error">{impErr}</div>}
      {imp && tpl && <div className="flash ok" data-testid="imported"><span>
        Imported from {imp.name}, filled in {fmtTime(imp.filledAt)}. {imp.found ? `${imp.found === 1 ? '1 signature was' : `${imp.found} signatures were`} read from it.` : 'It has no signature: sign it here.'}
        {imp.newer && ' The form has changed since it was downloaded: check every answer.'}
      </span></div>}

      {!tpl ? <PickForm templates={t.data.templates} itemName={(id) => items.find((i) => i.itemId === id)?.name} onPick={(id) => void pick(id)} /> : <div className="cf-grid">
        <section className="card col cf-setup" aria-label="The form">
          <div className="cf-name"><FormIcon pdf={!!tpl.fromPdf} /><h2>{tpl.name}</h2>
            <button type="button" className="btn small" onClick={() => (touched || restored || imp ? setChanging(true) : void pick(null))}>Change form</button></div>
          {multi && <Steps steps={steps} now={0} you />}
          <div className="cf-two">
            {!df && <label className="field"><span>Date</span><input type="date" value={completedOn} max={todayIso()} onChange={(e) => setCompletedOn(e.target.value)} />
              {completedOn > todayIso() && <span className="small cf-bad" role="alert">This date is in the future</span>}</label>}
            <label className="field"><span>Renews</span><select value={itemId ?? ''} onChange={(e) => setItemId(Number(e.target.value) || null)}><option value="">Pick a binder item</option>
              {suggested.length > 0 && <optgroup label="Suggested">{suggested.map((i) => <option key={i.itemId} value={i.itemId}>{i.name}</option>)}</optgroup>}
              <optgroup label="All items">{items.map((i) => <option key={i.itemId} value={i.itemId}>{i.name}</option>)}</optgroup></select></label>
            {suggested.length > 0 && !itemId && <div className="chips cf-suggest" data-testid="item-suggestion">
              {suggested.map((i) => <button key={i.itemId} type="button" className="chip" onClick={() => setItemId(i.itemId)}>{i.name}</button>)}</div>}
          </div>
        </section>

        <div className="cf-main col">
          {onPage ? <>
            <FormPage url={offline ? offline.pdfs[`${tpl.id}@${tpl.version}`] ?? new ArrayBuffer(0) : `/api/forms/templates/${tpl.id}/blank?version=${tpl.version}`} fields={tpl.fields} step={0} data={data} onPatch={patch}
              errors={errors} sigs={sigs} onSigned={signed} grades={t.data.grades} focus={focus}
              locked={busy} names={{ examiner: me.name, candidate: b.data.name }}
              fullNotice={<>{problem && <div className="flash err" role="alert">{problem}</div>}{toFix}</>}
              toolbar={<><button type="button" className="btn small" onClick={() => setAsList(true)}>Fill in as a list</button>
                <button type="button" className="btn small primary fp-go" disabled={busy} onClick={validate}>{busy ? 'Sending…' : 'Validate'}</button></>} />
            {/* Boxes the form has no place for are filled in here, and printed on the signing record page. */}
            {step0.some((f) => f.type !== 'signature' && !f.place) && <section className="card cf-list">
              {step0.filter((f) => f.type !== 'signature' && !f.place).map((f) => (
                <FieldInput key={f.key} f={f} grades={t.data!.grades} value={data[f.key]} onChange={(v) => change(f.key, v)} />
              ))}</section>}
          </> : <section className="card col">
            <div className="cf-list-bar">
              <GradeButton fields={tpl.fields} step={0} grades={t.data.grades} data={data} errors={errors} onPatch={patch} disabled={busy} />
              {tpl.fromPdf && asList && <button type="button" className="btn small" onClick={() => setAsList(false)}>Fill in on the form</button>}
            </div>
            {/* A box the PDF repeats elsewhere (copyOf) is filled in once, in its first place. */}
            <div className="cf-list">{step0.filter((f) => f.type !== 'signature' && !f.copyOf && !f.partOf).map((f) => (
              <FieldInput key={f.key} f={f} grades={t.data!.grades} value={data[f.key]} onChange={(v) => change(f.key, v)} />
            ))}</div>
          </section>}
          {(padExaminer || padCandidate) && <section className={`card cf-sigs${padExaminer && padCandidate ? ' two' : ''}`} aria-label="Signatures">
            {padExaminer && <div className="cf-sig"><Signer role={multi ? steps[0] : 'Examiner'} name={me.name} />{imp?.pads.examiner ? <ImportedSig png={imp.pads.examiner} label="Examiner signature" onClear={() => setImp({ ...imp, pads: { ...imp.pads, examiner: undefined } })} /> : <SignaturePad key={`e${padsKey}`} ref={examiner} label="Examiner signature" initial={pads.examiner} onDraw={(png) => { setTouched(true); setPads((p) => ({ ...p, examiner: png })); }} />}</div>}
            {padCandidate && <div className="cf-sig"><Signer role={candidateRequired ? 'Pilot' : 'Pilot, optional'} name={b.data.name} />{imp?.pads.candidate ? <ImportedSig png={imp.pads.candidate} label="Candidate signature" onClear={() => setImp({ ...imp, pads: { ...imp.pads, candidate: undefined } })} /> : <SignaturePad key={`c${padsKey}`} ref={candidate} label="Candidate signature" initial={pads.candidate} onDraw={(png) => { setTouched(true); setPads((p) => ({ ...p, candidate: png })); }} />}</div>}
          </section>}
        </div>

        <section className="card col cf-finish" aria-label="What gets filed">
          {asked.length > 0 && <div className="cf-progress"><span className="small">{answered} of {asked.length} required answered</span>
            <div className="progress-bar" role="progressbar" aria-label="Required answers" aria-valuemin={0} aria-valuemax={asked.length} aria-valuenow={answered}><i className="p-done" style={{ width: `${(100 * answered) / asked.length}%` }} /></div></div>}
          {!own && <div className="cf-result" role="radiogroup" aria-label="Result">
            <button type="button" className={result === 'pass' ? 'on pass' : ''} aria-checked={result === 'pass'} role="radio" onClick={() => setResult('pass')}>Pass</button>
            <button type="button" className={result === 'fail' ? 'on fail' : ''} aria-checked={result === 'fail'} role="radio" onClick={() => setResult('fail')}>Not passed</button>
          </div>}
          <Facts rows={[
            ['Check date', later(df) ? atStep(df!) : date ? fmt(date) : null],
            own && ['Result', later(rf) ? atStep(rf!) : res === 'pass' ? 'Pass' : res === 'fail' ? 'Not passed' : null],
            ['Renews', itemName, 'cf-dup'],
            res === 'pass' && kit && ['New expiry', 'Worked out when it is sent'],
            res === 'pass' && calc && ['New expiry', <b>{calc.expiresOn ? fmt(calc.expiresOn) : 'None'}</b>],
            res === 'fail' && ['New expiry', 'No change'],
            multi && ['Approved by', steps[steps.length - 1]],
          ]} />
          {res === 'pass' && calc && calc.steps.length > 0 && <HowWorkedOut steps={calc.steps} />}
          {problem && <div className="flash err" role="alert" ref={problemAt}>{problem}</div>}
          {onPage ? <>
            {toFix}
            <button className="btn primary cf-go" disabled={busy} onClick={validate}>{busy ? (kit ? 'Saving…' : 'Sending…') : `Validate and ${sendTo ?? 'send for approval'}`}</button>
          </> : <>
            <button className="btn primary cf-go" disabled={busy || (!multi && res === 'pass' && !fileTo)} onClick={submit}>{busy ? 'Signing…' : `Sign and ${sendTo ?? 'file'}`}</button>
            {!busy && todo.length > 0 && <ul className="cf-todo" data-testid="sign-hint">{todo.map((x) => <li key={x}>{x[0].toUpperCase() + x.slice(1)}</li>)}</ul>}
          </>}
        </section>
      </div>}
      {changing && <Modal title="Change form?" onClose={() => setChanging(false)}>
        <p className="cf-p">What is filled in on {tpl?.name} is cleared.</p>
        <div className="row cf-end"><button className="btn" onClick={() => setChanging(false)}>Cancel</button><button className="btn primary" onClick={() => { setChanging(false); startAgain(); }}>Clear and change</button></div>
      </Modal>}
    </div>
  );
}

/** The published forms, one a row: tap one to fill it in. */
function PickForm({ templates, itemName, onPick }: { templates: FormTemplate[]; itemName: (id: number) => string | undefined; onPick: (id: number) => void }) {
  const [q, setQ] = useState('');
  if (!templates.length) return <section className="card muted">No check forms are published yet.</section>;
  const list = templates.filter((x) => x.name.toLowerCase().includes(q.trim().toLowerCase()));
  return (
    <section className="card cf-pick" aria-label="Pick a form">
      <h2>Pick a form</h2>
      {templates.length > 8 && <input className="cf-search" type="search" placeholder="Find a form" aria-label="Find a form" value={q} onChange={(e) => setQ(e.target.value)} />}
      <ul className="cf-people">
        {list.map((x) => {
          const sub = [x.item_id && itemName(x.item_id) && `Renews ${itemName(x.item_id)}`, (x.steps?.length ?? 0) > 1 && `${x.steps!.length} sign-offs`].filter(Boolean).join(' · ');
          return <li key={x.id}><button type="button" className="list-row cf-form" onClick={() => onPick(x.id)}>
            <FormIcon pdf={!!x.fromPdf} /><span><b>{x.name}</b>{sub && <small>{sub}</small>}</span><span className="chev" aria-hidden="true">›</span></button></li>;
        })}
        {!list.length && <li className="muted small">No form by that name</li>}
      </ul>
    </section>
  );
}
export const Signer = ({ role, name }: { role: string; name: string }) => <div className="cf-signer"><b>{name}</b><span>{role}</span></div>;

/** The form as a PDF to fill in with no signal. On an iPad or phone it opens the share sheet (Save to Files, Adobe
 *  Acrobat, Markup): a plain download does not work in the app added to the home screen, and on an iPad Safari
 *  shows the PDF where it cannot be filled in. Elsewhere it is an ordinary download. */
function FillableDownload({ href, name }: { href: string; name: string }) {
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const touch = typeof navigator !== 'undefined' && navigator.maxTouchPoints > 1 && typeof navigator.canShare === 'function'
    && navigator.canShare({ files: [new File([''], 'x.pdf', { type: 'application/pdf' })] });
  const share = async (f: File) => {
    try { await navigator.share({ files: [f], title: f.name }); setFile(null); }
    catch (e) {
      if ((e as Error).name === 'AbortError') { setFile(null); return; }
      setFile(f); // the iPad wants a second tap to open the share sheet
    }
  };
  async function get() {
    setBusy(true); setErr(null);
    try {
      const r = await fetch(href, { credentials: 'same-origin' });
      if (!r.ok) throw new Error((await r.json().catch(() => null))?.error ?? `The form could not be downloaded (${r.status}).`);
      const f = new File([await r.blob()], name.replace(/[\\/:*?"<>|]+/g, ' '), { type: 'application/pdf' });
      await share(f);
    } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  }
  if (!touch) return <a className="btn small" data-testid="download-fillable" href={href} download>Download PDF</a>;
  return <>
    {file ? <button type="button" className="btn small primary" onClick={() => void share(file)}>Save or open the PDF</button>
      : <button type="button" className="btn small" data-testid="download-fillable" disabled={busy} onClick={() => void get()}>{busy ? 'Getting the form…' : 'Download PDF'}</button>}
    {err && <span role="alert" style={{ color: 'var(--bad)' }}>{err}</span>}
  </>;
}

/** Import a form filled in outside PTR, on a PDF downloaded from here. */
function ImportBar({ busy, onFile }: { busy: boolean; onFile: (f: File) => void }) {
  const id = useId();
  return (
    <>
      <label htmlFor={id} className="btn small" aria-disabled={busy}>{busy ? 'Reading…' : 'Import PDF'}</label>
      <input id={id} type="file" accept="application/pdf,.pdf" aria-label="Import a filled-in PDF" style={{ position: 'absolute', width: 1, height: 1, opacity: 0 }} disabled={busy}
        onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) onFile(f); }} />
    </>
  );
}
/** A signature read from an imported form, in place of a pad. */
function ImportedSig({ png, label, onClear }: { png: string; label: string; onClear: () => void }) {
  return (
    <div className="sig">
      <img src={png} alt={`${label}, from the imported form`} className="sign" />
      <button type="button" className="btn small sig-clear" onClick={onClear}>Sign again</button>
    </div>
  );
}

/** One question of a form, as an input. */
export function FieldInput({ f, grades, value, onChange, readOnly }: { f: FormField; grades: string[]; value: unknown; onChange: (v: unknown) => void; readOnly?: boolean }) {
  if (f.type === 'grade') return <GradePick label={`${f.label}${f.required && !readOnly ? ' *' : ''}`} grades={grades} value={String(value ?? '')} onChange={onChange} readOnly={readOnly} />;
  return (
    <label className={f.type === 'checkbox' ? 'check' : 'field'}>
      {f.type === 'checkbox' ? <><input type="checkbox" disabled={readOnly} checked={value === true} onChange={(e) => onChange(e.target.checked)} />{f.label}</> : <>
        <span>{f.label}{f.required && !readOnly && ' *'}</span>
        {f.type === 'textarea' ? <textarea readOnly={readOnly} placeholder={readOnly ? 'Blank' : undefined} value={String(value ?? '')} onChange={(e) => onChange(e.target.value)} />
          : f.type === 'select' ? <select disabled={readOnly} value={String(value ?? '')} onChange={(e) => onChange(e.target.value)}><option value="" />{(f.options ?? []).map((o) => <option key={o}>{o}</option>)}</select>
          : readOnly ? <input readOnly value={f.type === 'date' && /^\d{4}-\d{2}-\d{2}$/.test(String(value)) ? fmt(String(value)) : String(value ?? '')} placeholder="Blank" />
          : <input type={f.type === 'date' ? 'date' : 'text'} value={String(value ?? '')} onChange={(e) => onChange(e.target.value)} />}
      </>}
    </label>
  );
}

/** A grade from 1 to 4 as four buttons side by side: one tap each on a tablet, instead of opening a list 18 times.
 *  Tapping the chosen grade again clears it. The arrow keys move between grades, as in any set of radio buttons. */
export function GradePick({ label, grades, value, onChange, readOnly }: { label: string; grades: string[]; value: string; onChange: (v: string) => void; readOnly?: boolean }) {
  const id = useId();
  const at = grades.indexOf(value);
  const key = (e: React.KeyboardEvent<HTMLButtonElement>, i: number) => {
    const step = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
    if (!step || readOnly) return;
    e.preventDefault();
    const n = (i + step + grades.length) % grades.length;
    onChange(grades[n]);
    (e.currentTarget.parentElement?.children[n] as HTMLElement | undefined)?.focus();
  };
  return (
    <div className="field">
      <span id={id}>{label}</span>
      <div className="grades" role="radiogroup" aria-labelledby={id} aria-readonly={readOnly || undefined}>
        {grades.map((g, i) => {
          const [num, ...rest] = g.split(/\s+[–-]\s+/);
          return (
            <button key={g} type="button" role="radio" aria-checked={value === g} aria-label={g} disabled={readOnly && value !== g}
              tabIndex={(at < 0 ? i === 0 : at === i) ? 0 : -1} className={value === g ? 'on' : ''}
              onClick={() => { if (!readOnly) onChange(value === g ? '' : g); }} onKeyDown={(e) => key(e, i)}>
              <b>{rest.length ? num : g}</b>{rest.length > 0 && <span>{rest.join(' – ')}</span>}
            </button>
          );
        })}
      </div>
    </div>
  );
}

export interface SignatureHandle { data: () => string | null }
export function SignaturePad({ ref, label, initial, onDraw }: { ref: React.Ref<SignatureHandle>; label: string; initial?: string | null; onDraw?: (png: string | null) => void }) {
  const c = useRef<HTMLCanvasElement>(null);
  const drawn = useRef(false);
  const [ink, setInk] = useState(false);
  // The signature as last drawn: shown again when the pad is made again (turned sideways, or a kept draft opened).
  const last = useRef<string | null>(initial ?? null);
  const told = useRef(onDraw);
  told.current = onDraw;
  useEffect(() => {
    const el = c.current!;
    const g = el.getContext('2d')!;
    let down = false;
    let live = true;
    // Draws a kept signature back, centred, made smaller if the box is now smaller (never larger).
    const paint = (png: string) => {
      const im = new Image();
      im.onload = () => {
        if (!live || last.current !== png) return;
        const r = el.getBoundingClientRect();
        const w = im.width / devicePixelRatio, h = im.height / devicePixelRatio;
        const k = Math.min(1, r.width / w, r.height / h);
        g.drawImage(im, (r.width - w * k) / 2, (r.height - h * k) / 2, w * k, h * k);
        drawn.current = true; setInk(true);
      };
      im.src = png;
    };
    // The drawing surface matches the box's size on screen. When the box changes size (a tablet or phone turned
    // sideways), it is made again: otherwise the ink lands away from the finger, or not at all. What was signed is
    // drawn back into it.
    let size = '';
    const fit = () => {
      const r = el.getBoundingClientRect();
      if (!r.width || `${r.width}x${r.height}` === size) return;
      size = `${r.width}x${r.height}`;
      el.width = Math.round(r.width * devicePixelRatio); el.height = Math.round(r.height * devicePixelRatio);
      g.setTransform(el.width / r.width, 0, 0, el.height / r.height, 0, 0); g.lineWidth = 2.2; g.lineCap = 'round'; g.strokeStyle = '#101048';
      down = false; drawn.current = false;
      if (last.current) paint(last.current);
    };
    fit();
    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(fit) : null;
    ro?.observe(el);
    const pt = (e: PointerEvent) => { const b = el.getBoundingClientRect(); return [e.clientX - b.left, e.clientY - b.top] as const; };
    const start = (e: PointerEvent) => { fit(); down = true; el.setPointerCapture(e.pointerId); const [x, y] = pt(e); g.beginPath(); g.moveTo(x, y); };
    const move = (e: PointerEvent) => { if (!down) return; const [x, y] = pt(e); g.lineTo(x, y); g.stroke(); drawn.current = true; };
    const end = () => {
      if (down && drawn.current) { last.current = el.toDataURL('image/png'); setInk(true); told.current?.(last.current); }
      down = false;
    };
    el.addEventListener('pointerdown', start); el.addEventListener('pointermove', move); el.addEventListener('pointerup', end); el.addEventListener('pointercancel', end);
    return () => { live = false; ro?.disconnect(); el.removeEventListener('pointerdown', start); el.removeEventListener('pointermove', move); el.removeEventListener('pointerup', end); el.removeEventListener('pointercancel', end); };
  }, []);
  const handle = { data: () => (drawn.current ? c.current!.toDataURL('image/png') : null) };
  if (typeof ref === 'function') ref(handle); else if (ref) (ref as React.RefObject<SignatureHandle | null>).current = handle;
  return (
    <div className={`sig${ink ? ' inked' : ''}`}>
      <canvas ref={c} className="sign" aria-label={label} />
      <button type="button" className="btn small sig-clear" disabled={!ink} onClick={() => { setInk(false); const el = c.current!; el.getContext('2d')!.clearRect(0, 0, el.width, el.height); drawn.current = false; last.current = null; told.current?.(null); }}>Clear</button>
    </div>
  );
}
