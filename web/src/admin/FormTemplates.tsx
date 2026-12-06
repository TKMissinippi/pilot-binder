// Check form templates (admins): make a form from the company's own blank PDF form, or as a list of fields in the
// app; name and fix the fields beside a preview of the form; publish it as a locked version; retire old forms.
import { useEffect, useMemo, useRef, useState } from 'react';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { api } from '../api';
import { navigate } from '../router';
import { fmtTime, Flash, Loading, useAction, useLoad } from '../ui';
import { openPdf } from '../pdf';
import type { FormField, TagInfo, TrainingItem, Who, Workflow } from '../types';
import { FORMATS, FORMAT_NAMES, checkAnswers, withImplicitRules, type Problem } from '../../../server/src/lib/formRules';
import { FormPage, type Who as Signer } from './FormPage';

interface Version { version: number; published_at: string; published_by: string | null; used: number; note: string | null }
interface Tpl {
  id: number; name: string; itemId: number | null; fields: FormField[]; status: 'draft' | 'published' | 'retired'; version: number | null; changed: boolean;
  updatedAt: string | null; pdf: { filename: string; size: number; pages: { w: number; h: number }[] } | null; versions: Version[];
  workflow: Workflow | null; published: FormField[] | null;
}
interface Person { id: number; name: string; role: string; status: string }
const SIGN_ROLES: [string, string][] = [['admin', 'Admin'], ['chief_pilot', 'Chief Pilot'], ['training_captain', 'Training Captain']];
const VIEW_ROLES: [string, string][] = [['chief_pilot', 'Chief Pilot'], ['training_captain', 'Training Captain'], ['auditor', 'Auditor']];
const emptyWho = (): Who => ({ roles: [], tags: [], users: [], candidate: false, outside: false });
export const defaultWorkflow = (): Workflow => ({ steps: [{ name: 'Examiner', who: { roles: ['admin', 'chief_pilot', 'training_captain'], tags: [], users: [] } }], view: { roles: ['admin', 'training_captain'], tags: [], users: [] }, rules: { notAboutSelf: true, differentPeople: true } });

const TYPES: [FormField['type'], string][] = [['text', 'Text'], ['textarea', 'Long text'], ['date', 'Date'], ['select', 'Choice'], ['grade', 'Grade 1 to 4'], ['checkbox', 'Tick box'], ['signature', 'Signature']];
const BINDS: [NonNullable<FormField['bind']>, string][] = [['pilot.name', "Pilot's name"], ['pilot.licenceType', 'Licence type'], ['pilot.licenceNumber', 'Licence number'], ['pilot.base', 'Home base'], ['examiner.name', "Examiner's name"], ['today', "Today's date"]];

export function FormTemplates({ path }: { path: string }) {
  const m = path.match(/^\/forms\/(\d+)/);
  return m ? <Editor id={Number(m[1])} /> : <TemplateList />;
}

export const statusText = (t: Pick<Tpl, 'status' | 'version' | 'changed'>) =>
  t.status === 'retired' ? 'Retired' : !t.version ? 'Draft, not published' : t.changed ? `Version ${t.version} in use, changes not published` : `Version ${t.version} in use`;

function TemplateList() {
  const list = useLoad(() => api.get<Tpl[]>('/forms/templates/manage'));
  const items = useLoad(() => api.get<TrainingItem[]>('/training'));
  const [name, setName] = useState('');
  const [flash, setFlash] = useState<string | null>(null);
  const { busy, err, run } = useAction();
  async function upload(f: File) {
    const fd = new FormData();
    if (name.trim()) fd.append('name', name.trim());
    fd.append('file', f);
    const r = await run(() => api.upload<{ id: number; fields: number; removed: string[] }>('/forms/templates/upload', fd));
    if (r) navigate(`/forms/${r.id}?new=${r.fields}${r.removed.length ? '&scripts=1' : ''}`);
  }
  async function blank() {
    const r = await run(() => api.post<{ id: number }>('/forms/templates', { name: name.trim(), itemId: null, fields: [] }));
    if (r) navigate(`/forms/${r.id}`);
  }
  const itemName = (id: number | null) => (id && items.data?.find((i) => i.id === id)?.name) || '—';
  return (
    <>
      <h1>Check form templates</h1>
      <Flash msg={flash} onClose={() => setFlash(null)} />
      {err && <div className="flash err">{err}</div>}
      <section className="card col">
        <h2>New check form</h2>
        <p className="small muted" style={{ margin: 0 }}>Upload the blank form as a PDF. If it has fillable fields (most official forms do), they are read for you; you then name them and publish. Nothing is offered to examiners until you publish it.</p>
        <label className="field" style={{ maxWidth: 420 }}><span>Name <span className="hint">optional for an upload: the PDF's title is used</span></span><input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. BE20 PPC (company form)" /></label>
        <div className="row">
          <label className="field"><span>Blank form (PDF)</span><input type="file" accept="application/pdf,.pdf" disabled={busy} onChange={(e) => { const f = e.target.files?.[0]; if (f) void upload(f); e.target.value = ''; }} /></label>
          <span className="small muted">or</span>
          <button className="btn" disabled={busy || !name.trim()} onClick={blank}>Make a form in the app</button>
        </div>
        {busy && <div className="small muted">Checking and reading the form…</div>}
      </section>
      <section className="card">
        {!list.data ? <Loading error={list.error} /> : (
          <table className="list" aria-label="Check form templates">
            <thead><tr><th>Form</th><th>Status</th><th>Made from</th><th>Renews</th><th>Fields</th><th>Last change</th></tr></thead>
            <tbody>{list.data.map((t) => (
              <tr key={t.id} className="click" onClick={() => navigate(`/forms/${t.id}`)}>
                <td><a href={`/forms/${t.id}`} onClick={(e) => { e.preventDefault(); navigate(`/forms/${t.id}`); }}><b>{t.name}</b></a></td>
                <td><span className={`badge ${t.status === 'retired' ? 'b-on_file' : !t.version ? 'b-pending' : t.changed ? 'b-due60' : 'b-current'}`}>{statusText(t)}</span></td>
                <td className="small">{t.pdf ? `PDF, ${t.pdf.pages.length} page${t.pdf.pages.length === 1 ? '' : 's'}` : 'Made in the app'}</td>
                <td className="small">{itemName(t.itemId)}</td>
                <td className="small">{t.fields.length}</td>
                <td className="small">{t.updatedAt ? fmtTime(t.updatedAt) : '—'}</td>
              </tr>
            ))}</tbody>
          </table>
        )}
      </section>
    </>
  );
}

function Editor({ id }: { id: number }) {
  const t = useLoad(() => api.get<Tpl>(`/forms/templates/${id}`), [id]);
  const items = useLoad(() => api.get<TrainingItem[]>('/training'));
  const tags = useLoad(() => api.get<TagInfo[]>('/tags'));
  const people = useLoad(() => api.get<Person[]>('/users'));
  const [draft, setDraft] = useState<{ name: string; itemId: number | null; fields: FormField[]; workflow?: Workflow } | null>(null);
  const [sel, setSel] = useState<string | null>(null);
  // Drawing a box on the form: for an existing field (its key) or a new one ('new').
  const [drawFor, setDrawFor] = useState<string | null>(null);
  const [flash, setFlash] = useState<string | null>(() => {
    const q = new URLSearchParams(location.search);
    if (!q.has('new')) return null;
    const n = Number(q.get('new'));
    return `${n ? `${n} field${n === 1 ? '' : 's'} read from the form.` : 'This PDF has no fillable fields, so the app looks for its answer boxes (lines, empty boxes, table cells and tick boxes). Keep the ones that are answers; draw any it missed on the form (Draw a new field), or add fields that are printed on a signing record page after the form.'}${q.get('scripts') ? ' Scripts in the PDF (buttons, date formatting) were taken out.' : ''} Check each field, then publish.`;
  });
  // Answer boxes found on the form (phase 9): suggestions the admin ticks or unticks, then adds as fields.
  const [found, setFound] = useState<{ fields: Found[]; keep: Set<string>; scanned: number; pages: number } | null>(null);
  const [finding, setFinding] = useState(false);
  const autoFind = useRef(new URLSearchParams(location.search).get('new') === '0');
  const { busy, err, run } = useAction();
  const [trying, setTrying] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const asDraft = (x: Tpl) => ({ name: x.name, itemId: x.itemId, fields: x.fields, ...(x.workflow ? { workflow: x.workflow } : {}) });
  useEffect(() => { if (t.data) setDraft(asDraft(t.data)); }, [t.data]);
  // On a tablet the form sits above the list of fields: drawing a box for a field brings the form into view.
  useEffect(() => {
    if (!drawFor) return;
    const el = document.querySelector('.form-edit-pdf');
    const r = el?.getBoundingClientRect();
    if (el && r && (r.top < 0 || r.top > innerHeight * 0.5)) el.scrollIntoView({ block: 'start', behavior: 'smooth' });
  }, [drawFor]);
  async function find() {
    setFinding(true);
    const r = await run(() => api.post<{ fields: Found[]; scanned: number; pages: number }>(`/forms/templates/${id}/detect`));
    setFinding(false);
    if (r) setFound({ ...r, keep: new Set(r.fields.map((f) => f.key)) });
  }
  // A form uploaded with no fillable fields: look for its answer boxes straight away.
  useEffect(() => { if (autoFind.current && t.data?.pdf && !t.data.fields.length) { autoFind.current = false; void find(); } }, [t.data]); // eslint-disable-line react-hooks/exhaustive-deps
  function addFound() {
    if (!found || !draft) return;
    const used = new Set(draft.fields.map((f) => f.key));
    const add = found.fields.filter((f) => found.keep.has(f.key)).map(({ why: _why, ...f }) => {
      let k = f.key, n = 2; while (used.has(k)) k = `${f.key.slice(0, 34)}_${n++}`;
      used.add(k);
      return { ...f, key: k };
    });
    setDraft({ ...draft, fields: [...draft.fields, ...add] });
    setFound(null);
    setFlash(`${add.length} field${add.length === 1 ? '' : 's'} added. Check each name and kind (and who signs), then save.`);
  }
  const toggleFound = (k: string) => { if (!found) return; const keep = new Set(found.keep); if (keep.has(k)) keep.delete(k); else keep.add(k); setFound({ ...found, keep }); };
  if (!t.data || !draft) return <Loading error={t.error} />;
  const tpl = t.data;
  const dirty = JSON.stringify(asDraft(tpl)) !== JSON.stringify(draft);
  const setField = (key: string, patch: Partial<FormField>) => setDraft({ ...draft, fields: draft.fields.map((f) => (f.key === key ? { ...f, ...patch } : f)) });
  const move = (i: number, d: -1 | 1) => { const f = [...draft.fields]; const j = i + d; if (j < 0 || j >= f.length) return; [f[i], f[j]] = [f[j], f[i]]; setDraft({ ...draft, fields: f }); };
  function addField() {
    const used = new Set(draft!.fields.map((f) => f.key));
    let n = draft!.fields.length + 1; while (used.has(`field_${n}`)) n++;
    const f: FormField = { key: `field_${n}`, label: 'New field', type: 'text', required: false };
    setDraft({ ...draft!, fields: [...draft!.fields, f] }); setSel(f.key);
  }
  function drawn(place: Place) {
    if (drawFor === 'new') {
      const used = new Set(draft!.fields.map((f) => f.key));
      let n = draft!.fields.length + 1; while (used.has(`field_${n}`)) n++;
      const f: FormField = { key: `field_${n}`, label: 'New field', type: 'text', required: false, place };
      setDraft({ ...draft!, fields: [...draft!.fields, f] }); setSel(f.key);
      setTimeout(() => { const el = document.getElementById(`field-${f.key}`); el?.scrollIntoView({ block: 'center', behavior: 'smooth' }); el?.querySelector('input')?.select(); }, 50);
    } else if (drawFor) { setField(drawFor, { place }); setSel(drawFor); }
    setDrawFor(null);
  }
  async function save() {
    const r = await run(() => api.put<Tpl>(`/forms/templates/${id}`, draft));
    if (r) { setFlash('Saved. Publish when it is ready for examiners.'); t.reload(); }
  }
  async function publish(note?: string) {
    const r = await run(() => api.post<{ version: number }>(`/forms/templates/${id}/publish`, note ? { note } : {}));
    if (r) { setPublishing(false); setFlash(`Published as version ${r.version}. Examiners now get this version; forms already filled keep the version they used.`); t.reload(); }
  }
  async function act(what: 'retire' | 'restore') {
    if (await run(() => api.post(`/forms/templates/${id}/${what}`))) { setFlash(what === 'retire' ? 'Retired. It is no longer offered; filled forms keep it.' : 'Back in use.'); t.reload(); }
  }
  async function remove() {
    if (await run(() => api.del(`/forms/templates/${id}`))) navigate('/forms');
  }
  async function replacePdf(f: File) {
    const fd = new FormData(); fd.append('file', f);
    const r = await run(() => api.upload<Tpl>(`/forms/templates/${id}/pdf`, fd, 'PUT'));
    if (r) { setFlash(`New edition read: ${r.fields.length} fields. Names and settings you gave fields that are still there were kept. Check it, then publish.`); t.reload(); }
  }
  const itemsList = items.data?.filter((i) => i.active) ?? [];
  return (
    <>
      <button className="btn link" onClick={() => navigate('/forms')}>‹ All check forms</button>
      <Flash msg={flash} onClose={() => setFlash(null)} />
      {err && <div className="flash err">{err}</div>}
      <section className="card col">
        <div className="row between">
          <div className="col" style={{ gap: 4 }}>
            <h1>{tpl.name}</h1>
            <div className="small muted">{statusText(tpl)}{tpl.pdf ? ` · made from ${tpl.pdf.filename}` : ' · made in the app'}</div>
          </div>
          <div className="row" style={{ gap: 8 }}>
            <button className="btn" disabled={busy || !dirty} onClick={save}>Save changes</button>
            {tpl.status !== 'retired' && <button className="btn primary" disabled={busy || dirty || (!!tpl.version && !tpl.changed)} title={dirty ? 'Save first' : undefined} onClick={() => (tpl.version ? setPublishing(true) : void publish())}>{tpl.version ? `Publish version ${tpl.version + 1}` : 'Publish'}</button>}
            {tpl.status === 'retired' ? <button className="btn" disabled={busy} onClick={() => act('restore')}>Bring back</button>
              : tpl.version ? <button className="btn danger" disabled={busy} onClick={() => act('retire')}>Retire</button>
              : <button className="btn danger" disabled={busy} onClick={remove}>Delete draft</button>}
          </div>
        </div>
        {dirty && <div className="small" role="status">Unsaved changes.</div>}
        <div className="split">
          <label className="field"><span>Name</span><input value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} /></label>
          <label className="field"><span>Renews this binder item <span className="hint">when the check is passed</span></span>
            <select value={draft.itemId ?? ''} onChange={(e) => setDraft({ ...draft, itemId: Number(e.target.value) || null })}>
              <option value="">Chosen by the examiner each time</option>
              {itemsList.map((i) => <option key={i.id} value={i.id}>{i.section_num} · {i.name}</option>)}
            </select></label>
        </div>
      </section>

      <section className="card col" aria-label="Sign-off steps">
        <h2>Sign-off steps and who sees it</h2>
        {!draft.workflow ? (
          <div className="row between">
            <span className="small">One step: any examiner fills and signs it, and the pilot may sign on the same tablet. Completed forms are seen by whoever sees the pilot's documents. (This form was set up before sign-off steps.)</span>
            <button className="btn small" onClick={() => setDraft({ ...draft, workflow: defaultWorkflow() })}>Set up steps and permissions</button>
          </div>
        ) : (
          <StepsEditor wf={draft.workflow} tags={tags.data ?? []} people={(people.data ?? []).filter((p) => p.role !== 'pilot' && p.status !== 'disabled')}
            onChange={(workflow) => setDraft({ ...draft, workflow, fields: draft.fields.map((f) => ((f.step ?? 0) >= workflow.steps.length ? { ...f, step: workflow.steps.length - 1 } : f)) })} />
        )}
      </section>

      <div className="form-edit">
        <section className="card col form-edit-fields">
          <div className="row between"><h2>Fields ({draft.fields.length})</h2><button className="btn small" onClick={addField}>Add a field</button></div>
          {(finding || found) && (
            <div className="found" role="region" aria-label="Answer boxes found on the form">
              {finding ? <p className="small" role="status">Looking for the answer boxes on the form… A scanned form is read page by page and takes a few seconds a page.</p>
                : found && !found.fields.length ? <><p className="small" role="status">No answer boxes were found{found.scanned ? ' on the scan' : ''}{draft.fields.some((f) => f.place) ? ' that are not already fields' : ''}. Draw each one on the form instead.</p>
                  <div><button className="btn small" onClick={() => setFound(null)}>Close</button></div></>
                : found && <>
                  <p className="small" role="status"><b>{found.fields.length} answer box{found.fields.length === 1 ? '' : 'es'} found</b>{found.scanned ? ` (read from the scan${found.scanned > 1 ? 's' : ''})` : ''}, named after the words beside them. Untick any that are not answers, then add the rest; you can rename, change, move or resize each one afterwards.</p>
                  <div className="row" style={{ gap: 8 }}>
                    <button className="btn link small" onClick={() => setFound({ ...found, keep: new Set(found.fields.map((f) => f.key)) })}>Tick all</button>
                    <button className="btn link small" onClick={() => setFound({ ...found, keep: new Set() })}>Untick all</button>
                  </div>
                  <ul className="found-list">{found.fields.map((f) => (
                    <li key={f.key}><label className="check">
                      <input type="checkbox" checked={found.keep.has(f.key)} onChange={() => toggleFound(f.key)} />
                      <span><b>{f.label}</b> <span className="small muted">{TYPES.find(([v]) => v === f.type)?.[1]}{f.bind ? `, ${BINDS.find(([v]) => v === f.bind)?.[1]?.toLowerCase()}` : ''}{f.signer ? `, signed by the ${f.signer === 'candidate' ? 'pilot' : 'examiner'}` : ''} · {found.pages > 1 ? `page ${f.place.page + 1}, ` : ''}{f.why}</span></span>
                    </label></li>
                  ))}</ul>
                  <div className="row" style={{ gap: 8 }}>
                    <button className="btn primary small" disabled={!found.keep.size} onClick={addFound}>Add {found.keep.size} field{found.keep.size === 1 ? '' : 's'}</button>
                    <button className="btn small" onClick={() => setFound(null)}>Dismiss</button>
                  </div>
                </>}
            </div>
          )}
          {draft.fields.length === 0 && !found && !finding && <p className="small muted">No fields yet. Add the questions, tick boxes and signatures the examiner fills in.</p>}
          {draft.fields.map((f, i) => (
            <FieldRow key={f.key} f={f} all={draft.fields} i={i} last={i === draft.fields.length - 1} selected={sel === f.key} fromPdf={!!tpl.pdf} steps={draft.workflow?.steps.map((x) => x.name) ?? []}
              onSelect={() => setSel(f.key)} onChange={(p) => setField(f.key, p)} onMove={(d) => move(i, d)}
              onPlace={tpl.pdf ? () => { setSel(f.key); setDrawFor(f.key); } : undefined} drawing={drawFor === f.key}
              onRemove={() => setDraft({ ...draft, fields: draft.fields.filter((x) => x.key !== f.key) })} />
          ))}
        </section>
        {tpl.pdf && (
          <section className="card col form-edit-pdf">
            <div className="row between"><h2>The form</h2>
              <button className="btn small" disabled={!draft.fields.some((f) => f.place)} onClick={() => setTrying(true)}>Try it out</button>
              <label className="btn small" style={{ cursor: 'pointer' }}>Upload a new edition<input type="file" accept="application/pdf,.pdf" hidden disabled={busy} onChange={(e) => { const f = e.target.files?.[0]; if (f) void replacePdf(f); e.target.value = ''; }} /></label>
            </div>
            <div className="row" style={{ gap: 8 }}>
              {drawFor ? <>
                <span className="small" role="status"><b>Drag on the form</b> to draw the box for {drawFor === 'new' ? 'a new field' : `“${draft.fields.find((f) => f.key === drawFor)?.label}”`}, or click to put a one-line box there.</span>
                <button className="btn small" onClick={() => setDrawFor(null)}>Cancel</button>
              </> : <>
                <button className="btn small" onClick={() => setDrawFor('new')}>Draw a new field</button>
                <button className="btn small" disabled={finding || busy} onClick={() => void find()}>{finding ? 'Looking…' : 'Find the answer boxes'}</button>
              </>}
            </div>
            <FormPreview id={id} stamp={tpl.updatedAt ?? ''} pages={tpl.pdf.pages} fields={draft.fields} sel={sel} drawFor={drawFor} onDrawn={drawn} onCancelDraw={() => setDrawFor(null)}
              found={found ? found.fields.map((f) => ({ key: f.key, label: f.label, type: f.type, place: f.place, keep: found.keep.has(f.key) })) : []} onToggleFound={toggleFound}
              onPlace={(k, place) => setField(k, { place })}
              onSelect={(k, scroll = true) => { setSel(k); if (scroll) document.getElementById(`field-${k}`)?.scrollIntoView({ block: 'center', behavior: 'smooth' }); }} />
            <div className="tiny muted">Boxes show where each answer is printed; click one to find its field. Every box can be dragged, resized from its corner, or moved with the arrow keys (Shift: 10 points, Alt: resize). Use “Try it out” to fill it in as an examiner would before you publish.</div>
          </section>
        )}
      </div>

      {trying && tpl.pdf && <TryOut id={id} stamp={tpl.updatedAt ?? ''} fields={draft.fields} onClose={() => setTrying(false)} />}
      {publishing && <PublishBox version={(tpl.version ?? 0) + 1} changes={changesOf(tpl.published ?? [], draft.fields)} busy={busy} err={err} onCancel={() => setPublishing(false)} onPublish={(n) => void publish(n)} />}
      {tpl.versions.length > 0 && (
        <section className="card">
          <h2>Published versions</h2>
          <table className="list"><thead><tr><th>Version</th><th>Published</th><th>By</th><th>Filled</th><th>What changed</th><th /></tr></thead>
            <tbody>{tpl.versions.map((v) => (
              <tr key={v.version}><td>v{v.version}{v.version === tpl.version && tpl.status !== 'retired' ? ' (in use)' : ''}</td><td className="small">{fmtTime(v.published_at)}</td><td className="small">{v.published_by ?? 'Set up with the app'}</td>
                <td className="small">{v.used} time{v.used === 1 ? '' : 's'}</td><td className="small">{v.note ?? ''}</td>
                <td>{tpl.pdf && <a className="btn small" href={`/api/forms/templates/${id}/pdf?version=${v.version}`} target="_blank" rel="noopener">Blank form</a>}</td></tr>
            ))}</tbody>
          </table>
          <div className="tiny muted">A published version is never changed. Forms already filled keep the version they used.</div>
        </section>
      )}
    </>
  );
}

function FieldRow({ f, all, i, last, selected, fromPdf, steps, onSelect, onChange, onMove, onRemove, onPlace, drawing }: {
  f: FormField; all: FormField[]; i: number; last: boolean; selected: boolean; fromPdf: boolean; steps: string[];
  onSelect: () => void; onChange: (p: Partial<FormField>) => void; onMove: (d: -1 | 1) => void; onRemove: () => void;
  onPlace?: () => void; drawing?: boolean;
}) {
  return (
    <div id={`field-${f.key}`} className={`field-row ${selected ? 'on' : ''}`} onFocus={onSelect} onClick={onSelect} role="group" aria-label={`Field ${i + 1}: ${f.label}`}>
      <div className="row" style={{ gap: 8, alignItems: 'flex-end' }}>
        <label className="field grow" style={{ flex: '2 1 200px' }}><span>Label</span><input value={f.label} onChange={(e) => onChange({ label: e.target.value })} /></label>
        <label className="field" style={{ flex: '1 1 130px' }}><span>Kind</span>
          <select value={f.type} disabled={!!f.pdfName && f.type === 'signature'} onChange={(e) => {
            const type = e.target.value as FormField['type'];
            onChange({ type, ...(type === 'signature' ? { signer: f.signer ?? 'examiner', bind: undefined } : { signer: undefined }), ...(type === 'select' && !f.options?.length ? { options: ['Yes', 'No'] } : {}) });
          }}>{TYPES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></label>
        <label className="check small" style={{ paddingBottom: 12 }}><input type="checkbox" checked={!!f.required} onChange={(e) => onChange({ required: e.target.checked })} /> Required</label>
      </div>
      <div className="row" style={{ gap: 8, alignItems: 'flex-end' }}>
        {f.type === 'select' && <label className="field grow"><span>Choices <span className="hint">separated by commas</span></span><input value={(f.options ?? []).join(', ')} onChange={(e) => onChange({ options: e.target.value.split(',').map((x) => x.trim()).filter(Boolean).slice(0, 20) })} /></label>}
        {f.type === 'signature' ? (
          <label className="field"><span>Signed by</span><select value={f.signer ?? 'examiner'} onChange={(e) => onChange({ signer: e.target.value as 'examiner' | 'candidate' })}><option value="examiner">{steps.length > 1 ? "The step's signer" : 'The examiner'}</option><option value="candidate">The pilot, in person</option></select></label>
        ) : ['text', 'date'].includes(f.type) && (
          <label className="field"><span>Fills itself in with</span><select value={f.bind ?? ''} onChange={(e) => onChange({ bind: (e.target.value || undefined) as FormField['bind'] })}>
            <option value="">Nothing (typed in)</option>{BINDS.filter(([v]) => (f.type === 'date') === (v === 'today')).map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></label>
        )}
        {steps.length > 1 && <label className="field"><span>Step</span><select value={f.step ?? 0} onChange={(e) => onChange({ step: Number(e.target.value) || undefined })}>
          {steps.map((n, k) => <option key={k} value={k}>{k + 1}. {n}</option>)}</select></label>}
        <span className="tiny muted grow">{f.pdfName ? `Field "${f.pdfName}" in the PDF${f.place ? `, page ${f.place.page + 1}` : ''}`
          : f.place ? `Drawn on the form, page ${f.place.page + 1}` : fromPdf ? 'Not on the form: printed on the signing record page' : ''}
          {onPlace && <> <button type="button" className="btn link small" disabled={drawing} onClick={(e) => { e.stopPropagation(); onPlace(); }}>{drawing ? 'Drawing…' : f.place ? 'Draw again' : 'Draw on the form'}</button>
            {f.place && <> · <button type="button" className="btn link small" onClick={(e) => { e.stopPropagation(); onChange({ place: undefined }); }}>Take off the form</button></>}</>}
        </span>
        <div className="row" style={{ gap: 4 }}>
          <button className="btn small" aria-label="Move up" disabled={i === 0} onClick={() => onMove(-1)}>↑</button>
          <button className="btn small" aria-label="Move down" disabled={last} onClick={() => onMove(1)}>↓</button>
          <button className="btn small danger" onClick={onRemove}>Remove</button>
        </div>
      </div>
      {f.type !== 'signature' && <FieldRules f={f} all={all} onChange={onChange} />}
    </div>
  );
}

/** What Validate checks on a box, beyond "required" (server/src/lib/formRules.ts runs the same rules). */
function FieldRules({ f, all, onChange }: { f: FormField; all: FormField[]; onChange: (p: Partial<FormField>) => void }) {
  const others = all.filter((x) => x.key !== f.key && x.type !== 'signature');
  const dates = others.filter((x) => x.type === 'date');
  const groups = [...new Set(all.map((x) => x.group?.name).filter(Boolean))] as string[];
  const custom = !f.format && f.pattern != null;
  const n = [f.format || f.pattern, f.notFuture, f.after, f.requiredIf, f.group, f.dateStyle].filter(Boolean).length;
  return (
    <details className="small" onClick={(e) => e.stopPropagation()}>
      <summary>Rules for Validate{n ? ` (${n} set)` : ''}</summary>
      <div className="row" style={{ gap: 8, alignItems: 'flex-end', marginTop: 8 }}>
        {(f.type === 'text' || f.type === 'textarea') && <label className="field"><span>Format</span>
          <select aria-label="Format" value={f.format ?? (custom ? '__custom' : '')} onChange={(e) => { const v = e.target.value; onChange(v === '__custom' ? { format: undefined, pattern: f.pattern ?? '' } : { format: (v || undefined) as FormField['format'], pattern: undefined, patternHint: undefined }); }}>
            <option value="">Anything</option>{FORMAT_NAMES.map((k) => <option key={k} value={k}>{FORMATS[k].label} ({FORMATS[k].hint})</option>)}<option value="__custom">My own pattern…</option></select></label>}
        {custom && <>
          <label className="field"><span>Pattern <span className="hint">a regular expression</span></span><input aria-label="Pattern" value={f.pattern ?? ''} onChange={(e) => onChange({ pattern: e.target.value })} /></label>
          <label className="field"><span>Said as</span><input aria-label="Pattern said as" placeholder="e.g. 6 digits" value={f.patternHint ?? ''} onChange={(e) => onChange({ patternHint: e.target.value || undefined })} /></label>
        </>}
        {f.type === 'date' && <>
          <label className="field"><span>Printed as</span><select aria-label="Printed as" value={f.dateStyle ?? 'long'} onChange={(e) => onChange({ dateStyle: e.target.value === 'long' ? undefined : e.target.value as FormField['dateStyle'] })}>
            <option value="long">Dec 4, 2026</option><option value="dd/mm/yy">dd/mm/yy</option><option value="dd/mm/yyyy">dd/mm/yyyy</option></select></label>
          <label className="check small" style={{ paddingBottom: 12 }}><input type="checkbox" checked={!!f.notFuture} onChange={(e) => onChange({ notFuture: e.target.checked || undefined })} /> Not in the future</label>
          {dates.length > 0 && <label className="field"><span>Must be after</span><select aria-label="Must be after" value={f.after ?? ''} onChange={(e) => onChange({ after: e.target.value || undefined })}>
            <option value="">Any date</option>{dates.map((x) => <option key={x.key} value={x.key}>{x.label}</option>)}</select></label>}
        </>}
        {f.type === 'checkbox' ? <>
          <label className="field"><span>Goes with <span className="hint">same name = one group</span></span><input aria-label="Group" list="form-groups" placeholder="e.g. result" value={f.group?.name ?? ''}
            onChange={(e) => onChange({ group: e.target.value ? { pick: 'one', ...f.group, name: e.target.value.slice(0, 40) } : undefined })} /><datalist id="form-groups">{groups.map((g) => <option key={g} value={g} />)}</datalist></label>
          {f.group && <label className="field"><span>Tick</span><select aria-label="Tick" value={f.group.pick} onChange={(e) => onChange({ group: { ...f.group!, pick: e.target.value as 'one' } })}>
            <option value="one">Exactly one of the group</option><option value="max1">At most one</option><option value="min1">At least one</option></select></label>}
          {f.group && <label className="field"><span>Only when this is filled in</span><select aria-label="Group only when" value={f.group.when ?? ''} onChange={(e) => onChange({ group: { ...f.group!, when: e.target.value || undefined } })}>
            <option value="">Always</option>{others.filter((x) => x.type !== 'checkbox').map((x) => <option key={x.key} value={x.key}>{x.label}</option>)}</select></label>}
        </> : <>
          <label className="field"><span>Needed when</span><select aria-label="Needed when" value={f.requiredIf?.key ?? ''} onChange={(e) => onChange({ requiredIf: e.target.value ? { key: e.target.value, is: f.requiredIf?.is } : undefined })}>
            <option value="">{f.required ? 'Always (required)' : 'Never asked for'}</option>{others.map((x) => <option key={x.key} value={x.key}>{x.label}</option>)}</select></label>
          {f.requiredIf && <label className="field"><span>…is <span className="hint">blank = filled in or ticked</span></span><input aria-label="Needed when it is" placeholder="e.g. U" value={f.requiredIf.is ?? ''} onChange={(e) => onChange({ requiredIf: { key: f.requiredIf!.key, is: e.target.value || undefined } })} /></label>}
        </>}
      </div>
    </details>
  );
}

/** The blank form drawn with pdf.js, with a box over each field's place. */
type Place = NonNullable<FormField['place']>;
/** A field suggested from the boxes found on the form, with why it was suggested. */
type Found = FormField & { place: Place; why: string };
/** Every box can be moved and resized, the PDF's own fillable fields too: the answer is printed where the box is
 *  now (formPdf.fillFormPdf moves the field), so staff can fix a form's layout without a new PDF. */
const movable = (_f: FormField) => true;

/** The blank form drawn with pdf.js, with a box over each field's place. Boxes the app prints into can be dragged,
 *  resized from their corner (or moved with the arrow keys; Shift for bigger steps, Alt to resize), and new ones drawn. */
function FormPreview({ id, stamp, pages, fields, sel, onSelect, drawFor, onDrawn, onCancelDraw, onPlace, found, onToggleFound }: {
  id: number; stamp: string; pages: { w: number; h: number }[]; fields: FormField[]; sel: string | null; onSelect: (k: string, scroll?: boolean) => void;
  drawFor: string | null; onDrawn: (p: Place) => void; onCancelDraw: () => void; onPlace: (key: string, p: Place) => void;
  found: { key: string; label: string; type: FormField['type']; place: Place; keep: boolean }[]; onToggleFound: (key: string) => void;
}) {
  const [temp, setTemp] = useState<Place | null>(null);
  const drag = useRef<{ key: string; mode: 'move' | 'size'; sx: number; sy: number; orig: Place } | null>(null);
  const dragged = useRef(false);   // a drag just ended: its click does not also jump the list to the field
  const drawStart = useRef<{ x: number; y: number } | null>(null);
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [page, setPage] = useState(0);
  const canvas = useRef<HTMLCanvasElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    let live = true; let d: PDFDocumentProxy | null = null;
    openPdf(`/api/forms/templates/${id}/pdf?at=${encodeURIComponent(stamp)}`).then((x) => { d = x; if (live) setDoc(x); else void x.loadingTask.destroy(); }, (e) => live && setError(e.message));
    return () => { live = false; if (d) void d.loadingTask.destroy(); };
  }, [id, stamp]);
  useEffect(() => {
    const el = box.current; if (!el) return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth)); ro.observe(el);
    return () => ro.disconnect();
  }, []);
  // Follow the selected field to its page.
  useEffect(() => { const f = fields.find((x) => x.key === sel); if (f?.place && f.place.page !== page) setPage(f.place.page); }, [sel]); // eslint-disable-line react-hooks/exhaustive-deps
  const size = pages[page] ?? pages[0];
  const scale = width && size ? width / size.w : 0;
  useEffect(() => {
    if (!doc || !scale) return;
    let task: { cancel: () => void; promise: Promise<void> } | null = null; let live = true;
    (async () => {
      const p = await doc.getPage(page + 1);
      if (!live) return;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const vp = p.getViewport({ scale: scale * dpr });
      const c = canvas.current!;
      c.width = Math.floor(vp.width); c.height = Math.floor(vp.height);
      c.style.width = `${Math.floor(vp.width / dpr)}px`; c.style.height = `${Math.floor(vp.height / dpr)}px`;
      task = p.render({ canvas: c, viewport: vp } as any);
      await task!.promise;
    })().catch((e) => { if (live && e?.name !== 'RenderingCancelledException') setError(e.message); });
    return () => { live = false; task?.cancel(); };
  }, [doc, page, scale]);
  const onPage = useMemo(() => fields.filter((f) => f.place && f.place.page === page), [fields, page]);
  useEffect(() => {
    if (!drawFor) return;
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') { setTemp(null); onCancelDraw(); } };
    window.addEventListener('keydown', esc);
    return () => window.removeEventListener('keydown', esc);
  }, [drawFor]); // eslint-disable-line react-hooks/exhaustive-deps
  /** Kept on the page, at least 6 points each way, rounded to a tenth of a point. */
  const fit = (p: Place): Place => {
    const r = (v: number) => Math.round(v * 10) / 10;
    const w = Math.min(Math.max(6, p.w), size.w), h = Math.min(Math.max(6, p.h), size.h);
    return { page: p.page, x: r(Math.min(Math.max(0, p.x), size.w - w)), y: r(Math.min(Math.max(0, p.y), size.h - h)), w: r(w), h: r(h) };
  };
  // Screen to PDF points (PDF y runs up from the bottom of the page).
  const pt = (e: React.PointerEvent) => { const b = box.current!.getBoundingClientRect(); return { x: (e.clientX - b.left) / scale, y: size.h - (e.clientY - b.top) / scale }; };
  const startDrag = (e: React.PointerEvent, f: FormField, mode: 'move' | 'size') => {
    if (!movable(f) || drawFor) return;
    e.preventDefault(); e.stopPropagation();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    // Pointer movement in screen pixels, so a page that scrolls under the pointer does not move the box.
    drag.current = { key: f.key, mode, sx: e.clientX, sy: e.clientY, orig: f.place! };
    dragged.current = false;
    onSelect(f.key, false);   // selected, without scrolling the page under the pointer
  };
  const moveDrag = (e: React.PointerEvent) => {
    const d = drag.current; if (!d) return;
    const dx = (e.clientX - d.sx) / scale, dy = -(e.clientY - d.sy) / scale; const o = d.orig;
    if (Math.abs(dx) + Math.abs(dy) > 1) dragged.current = true;
    onPlace(d.key, fit(d.mode === 'move' ? { ...o, x: o.x + dx, y: o.y + dy } : { ...o, w: o.w + dx, h: o.h - dy, y: o.y + dy }));
  };
  const endDrag = () => { drag.current = null; };
  const keyMove = (e: React.KeyboardEvent, f: FormField) => {
    const dirs: Record<string, [number, number]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, 1], ArrowDown: [0, -1] };
    const d = dirs[e.key]; if (!d || !movable(f)) return;
    e.preventDefault();
    const k = e.shiftKey ? 10 : 1; const o = f.place!;
    onPlace(f.key, fit(e.altKey ? { ...o, w: o.w + d[0] * k, h: o.h - d[1] * k, y: o.y + d[1] * k } : { ...o, x: o.x + d[0] * k, y: o.y + d[1] * k }));
  };
  const rectOf = (a: { x: number; y: number }, b: { x: number; y: number }): Place => ({ page, x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y) });
  const drawDown = (e: React.PointerEvent) => { e.preventDefault(); (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId); drawStart.current = pt(e); setTemp(null); };
  const drawMove = (e: React.PointerEvent) => { if (drawStart.current) setTemp(rectOf(drawStart.current, pt(e))); };
  const drawUp = (e: React.PointerEvent) => {
    const s0 = drawStart.current; if (!s0) return;
    drawStart.current = null; setTemp(null);
    const r = rectOf(s0, pt(e));
    // A click without a drag puts a one-line box there.
    onDrawn(fit(r.w < 4 && r.h < 4 ? { page, x: s0.x, y: s0.y - 18, w: 150, h: 18 } : r));
  };
  const at = (p: Place) => ({ left: p.x * scale, top: (size.h - p.y - p.h) * scale, width: Math.max(8, p.w * scale), height: Math.max(8, p.h * scale) });
  return (
    <div className="col" style={{ gap: 8 }}>
      {pages.length > 1 && (
        <div className="row" style={{ gap: 6 }}>
          <button className="btn small" disabled={page === 0} onClick={() => setPage(page - 1)}>‹</button>
          <span className="small">Page {page + 1} of {pages.length}</span>
          <button className="btn small" disabled={page >= pages.length - 1} onClick={() => setPage(page + 1)}>›</button>
        </div>
      )}
      {error && <div className="flash err">{error}</div>}
      <div ref={box} className="form-preview" style={{ height: size && scale ? size.h * scale : 400 }}>
        <canvas ref={canvas} aria-label={`Blank form, page ${page + 1}`} role="img" />
        {scale > 0 && onPage.map((f) => (
          <button key={f.key} type="button" className={`form-box ${f.type} ${sel === f.key ? 'on' : ''} ${movable(f) ? 'movable' : ''}`}
            title={movable(f) ? `${f.label}: drag to move, drag the corner to resize` : `${f.label}: a fillable field in the PDF, so its place comes from the PDF`}
            aria-label={`Place of ${f.label}`} style={at(f.place!)}
            onClick={() => { if (!dragged.current) onSelect(f.key); dragged.current = false; }} onKeyDown={(e) => keyMove(e, f)}
            onPointerDown={(e) => startDrag(e, f, 'move')} onPointerMove={moveDrag} onPointerUp={endDrag} onPointerCancel={endDrag}>
            {movable(f) && sel === f.key && <span className="form-box-label">{f.label}</span>}
            {movable(f) && <span className="form-box-handle" aria-hidden="true" onPointerDown={(e) => startDrag(e, f, 'size')} onPointerMove={moveDrag} onPointerUp={endDrag} onPointerCancel={endDrag} />}
          </button>
        ))}
        {scale > 0 && found.filter((f) => f.place.page === page).map((f) => (
          <button key={`found-${f.key}`} type="button" className={`form-box found-box ${f.type} ${f.keep ? 'keep' : 'drop'}`} aria-pressed={f.keep}
            title={`${f.label}: ${f.keep ? 'will be added (click to leave out)' : 'left out (click to add)'}`} aria-label={`Found: ${f.label}`} style={at(f.place)}
            onClick={() => onToggleFound(f.key)} />
        ))}
        {scale > 0 && drawFor && (
          <div className="form-draw" role="application" aria-label="Draw the box on the form" onPointerDown={drawDown} onPointerMove={drawMove} onPointerUp={drawUp}>
            {temp && <div className="form-box drawing" style={at(temp)} />}
          </div>
        )}
      </div>
    </div>
  );
}

/** The form's steps in order, who signs each, who sees completed forms, and the safety rules. */
function StepsEditor({ wf, tags, people, onChange }: { wf: Workflow; tags: TagInfo[]; people: Person[]; onChange: (w: Workflow) => void }) {
  const setStep = (i: number, p: Partial<Workflow['steps'][number]>) => onChange({ ...wf, steps: wf.steps.map((x, k) => (k === i ? { ...x, ...p } : x)) });
  const move = (i: number, d: -1 | 1) => { const s = [...wf.steps]; [s[i], s[i + d]] = [s[i + d], s[i]]; onChange({ ...wf, steps: s }); };
  return (
    <div className="col" style={{ gap: 12 }}>
      <p className="small muted" style={{ margin: 0 }}>Each step is filled and signed by one person, in order. The first step's people start the form. Earlier steps lock once signed; the person on a step can send the form back one step with a reason. When the last step is signed the form is filed; on a form with two or more steps, the last signature also approves the record.</p>
      <ol className="col" style={{ gap: 10, margin: 0, paddingLeft: 18 }}>
        {wf.steps.map((st, i) => (
          <li key={i}>
            <div className="field-row" role="group" aria-label={`Step ${i + 1}`}>
              <div className="row" style={{ gap: 8, alignItems: 'flex-end' }}>
                <label className="field grow"><span>Step {i + 1}</span><input value={st.name} maxLength={60} onChange={(e) => setStep(i, { name: e.target.value })} placeholder="e.g. Chief Pilot countersign" /></label>
                <button className="btn small" aria-label="Move step up" disabled={i === 0} onClick={() => move(i, -1)}>↑</button>
                <button className="btn small" aria-label="Move step down" disabled={i === wf.steps.length - 1} onClick={() => move(i, 1)}>↓</button>
                <button className="btn small danger" disabled={wf.steps.length === 1} onClick={() => onChange({ ...wf, steps: wf.steps.filter((_, k) => k !== i) })}>Remove step</button>
              </div>
              {i > 0 && (
                <div className="row small" role="radiogroup" aria-label={`Step ${i + 1}: who signs`} style={{ gap: 14, flexWrap: 'wrap' }}>
                  <label className="check"><input type="radio" name={`kind-${i}`} checked={!st.who.outside && !st.who.candidate} onChange={() => setStep(i, { who: { ...emptyWho() } })} /> Staff</label>
                  <label className="check"><input type="radio" name={`kind-${i}`} checked={!!st.who.candidate} onChange={() => setStep(i, { who: { ...emptyWho(), candidate: true } })} /> The candidate (signs in the pilot app)</label>
                  <label className="check"><input type="radio" name={`kind-${i}`} checked={!!st.who.outside} onChange={() => setStep(i, { who: { ...emptyWho(), outside: true } })} /> An outside person, by invitation</label>
                </div>
              )}
              {st.who.candidate ? <p className="small muted" style={{ margin: 0 }}>The pilot the form is about signs this step from their own app, under Forms to sign. Nobody else can sign it for them.</p>
                : st.who.outside ? <p className="small muted" style={{ margin: 0 }}>Someone without a login, such as a Transport Canada inspector or another operator's check pilot. Whoever signed an earlier step (or an admin) emails them a one-time link; they open it, type a code sent to the same email, and sign. They can also sign in person on the tablet.</p>
                : <WhoPicker label="Signed by" who={st.who} roles={SIGN_ROLES} tags={tags} people={people} onChange={(who) => setStep(i, { who })} />}
            </div>
          </li>
        ))}
      </ol>
      {wf.steps.length < 5 && <div><button className="btn small" onClick={() => onChange({ ...wf, steps: [...wf.steps, { name: wf.steps.length === 1 ? 'Chief Pilot countersign' : `Step ${wf.steps.length + 1}`, who: emptyWho() }] })}>Add a step</button></div>}
      <div className="field-row" role="group" aria-label="Who sees completed forms">
        <b className="small">Who sees completed forms <span className="muted">(Admin always)</span></b>
        <WhoPicker label="Seen by" who={wf.view} roles={VIEW_ROLES} tags={tags} people={people} onChange={(view) => onChange({ ...wf, view })} />
      </div>
      <div className="col" style={{ gap: 4 }}>
        <label className="check small"><input type="checkbox" checked={wf.rules.notAboutSelf} onChange={(e) => onChange({ ...wf, rules: { ...wf.rules, notAboutSelf: e.target.checked } })} /> Nobody signs a step of a form about themselves</label>
        <label className="check small"><input type="checkbox" checked={wf.rules.differentPeople} onChange={(e) => onChange({ ...wf, rules: { ...wf.rules, differentPeople: e.target.checked } })} /> One person signs only one step of a form</label>
      </div>
    </div>
  );
}

/** Roles as tick boxes; tags (used as permission groups) and specific people added from a list. */
function WhoPicker({ label, who, roles, tags, people, onChange }: { label: string; who: Who; roles: [string, string][]; tags: TagInfo[]; people: Person[]; onChange: (w: Who) => void }) {
  const toggle = (r: string) => onChange({ ...who, roles: who.roles.includes(r) ? who.roles.filter((x) => x !== r) : [...who.roles, r] });
  const tagName = (id: number) => tags.find((x) => x.id === id)?.name ?? `Tag ${id}`;
  const personName = (id: number) => people.find((x) => x.id === id)?.name ?? `Person ${id}`;
  return (
    <div className="row" style={{ gap: 14, alignItems: 'flex-start', flexWrap: 'wrap' }}>
      <div className="col" style={{ gap: 4 }}>
        <span className="tiny muted">{label}: roles</span>
        {roles.map(([v, l]) => <label key={v} className="check small"><input type="checkbox" checked={who.roles.includes(v)} onChange={() => toggle(v)} /> {l}</label>)}
      </div>
      <div className="col" style={{ gap: 4, minWidth: 200 }}>
        <label className="field"><span className="tiny muted">{label}: people with a tag</span>
          <select aria-label={`${label}: add a tag`} value="" onChange={(e) => { const id = Number(e.target.value); if (id && !who.tags.includes(id)) onChange({ ...who, tags: [...who.tags, id] }); }}>
            <option value="">Add a tag…</option>{tags.filter((x) => !who.tags.includes(x.id)).map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select></label>
        <div className="chips">{who.tags.map((id) => <button type="button" key={id} className="chip on" aria-label={`Remove tag ${tagName(id)}`} onClick={() => onChange({ ...who, tags: who.tags.filter((x) => x !== id) })}>{tagName(id)} ×</button>)}</div>
      </div>
      <div className="col" style={{ gap: 4, minWidth: 200 }}>
        <label className="field"><span className="tiny muted">{label}: specific people</span>
          <select aria-label={`${label}: add a person`} value="" onChange={(e) => { const id = Number(e.target.value); if (id && !who.users.includes(id)) onChange({ ...who, users: [...who.users, id] }); }}>
            <option value="">Add a person…</option>{people.filter((x) => !who.users.includes(x.id)).map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select></label>
        <div className="chips">{who.users.map((id) => <button type="button" key={id} className="chip on" aria-label={`Remove ${personName(id)}`} onClick={() => onChange({ ...who, users: who.users.filter((x) => x !== id) })}>{personName(id)} ×</button>)}</div>
      </div>
    </div>
  );
}

/** What publishing would change, against the version in use, in plain words. */
export function changesOf(before: FormField[], after: FormField[]): string[] {
  const out: string[] = [];
  const old = new Map(before.map((f) => [f.key, f]));
  const now = new Map(after.map((f) => [f.key, f]));
  for (const f of after) if (!old.has(f.key)) out.push(`Added “${f.label}”`);
  for (const f of before) if (!now.has(f.key)) out.push(`Removed “${f.label}”`);
  const rules = (f: FormField) => JSON.stringify([f.type, !!f.required, f.format, f.pattern, f.patternHint, f.notFuture, f.after, f.requiredIf, f.group, f.dateStyle, f.bind, f.signer, f.step ?? 0, f.options]);
  for (const f of after) {
    const o = old.get(f.key); if (!o) continue;
    if (o.label !== f.label) out.push(`Renamed “${o.label}” to “${f.label}”`);
    const a = o.place, b = f.place;
    if (!!a !== !!b || (a && b && (Math.abs(a.x - b.x) > 0.5 || Math.abs(a.y - b.y) > 0.5 || Math.abs(a.w - b.w) > 0.5 || Math.abs(a.h - b.h) > 0.5 || a.page !== b.page)))
      out.push(b ? `Moved or resized “${f.label}”` : `Took “${f.label}” off the page`);
    if (rules(o) !== rules(f)) out.push(`Changed the kind or rules of “${f.label}”`);
  }
  if (before.map((f) => f.key).join() !== after.map((f) => f.key).join() && !out.some((x) => /^(Added|Removed)/.test(x))) out.push('Changed the order of the fields');
  return out;
}

/** Publishing a new version of a form in use: what changed, and a note saying why, kept with the version. */
function PublishBox({ version, changes, busy, err, onCancel, onPublish }: { version: number; changes: string[]; busy: boolean; err: string | null; onCancel: () => void; onPublish: (note: string) => void }) {
  const [note, setNote] = useState('');
  return (
    <div className="modal-back" role="presentation">
      <div className="modal" role="dialog" aria-label={`Publish version ${version}`}>
        <h2>Publish version {version}</h2>
        <div className="small">Examiners get the new version straight away. Forms already filled keep the version they used, and the old version stays readable.</div>
        <div className="small"><b>What changes</b>{changes.length ? <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>{changes.slice(0, 30).map((c, i) => <li key={i}>{c}</li>)}{changes.length > 30 && <li>and {changes.length - 30} more</li>}</ul> : <div className="muted">Only the name, binder item, steps or the PDF changed.</div>}</div>
        <label className="field"><span>Why, in a sentence <span className="hint">kept with this version for audits</span></span>
          <textarea value={note} maxLength={500} placeholder="e.g. Moved the registration box; Valid to must now be after the check date" onChange={(e) => setNote(e.target.value)} /></label>
        {err && <div className="flash err">{err}</div>}
        <div className="row" style={{ justifyContent: 'flex-end' }}>
          <button className="btn" onClick={onCancel}>Cancel</button>
          <button className="btn primary" disabled={busy || !note.trim()} onClick={() => onPublish(note.trim())}>Publish version {version}</button>
        </div>
      </div>
    </div>
  );
}

/** The form as an examiner will see it, filled in on the page with Validate, using the changes not yet published.
 *  Nothing is saved or sent. */
function TryOut({ id, stamp, fields, onClose }: { id: number; stamp: string; fields: FormField[]; onClose: () => void }) {
  const [data, setData] = useState<Record<string, unknown>>({});
  const [sigs, setSigs] = useState<Partial<Record<Signer, string | null>>>({});
  const [problems, setProblems] = useState<Problem[] | null>(null);
  const [focus, setFocus] = useState<{ key: string; n: number } | null>(null);
  const step0 = fields.filter((f) => (f.step ?? 0) === 0);
  const find = (d: Record<string, unknown>, sg: typeof sigs) => {
    const p = checkAnswers(withImplicitRules(step0), d);
    for (const f of step0) if (f.type === 'signature' && f.required && f.place && !sg[f.signer === 'candidate' ? 'candidate' : 'examiner']) p.push({ key: f.key, message: `${f.label}: sign it` });
    return p;
  };
  const validate = () => { const p = find(data, sigs); setProblems(p); const k = p.find((x) => x.key)?.key; if (k) setFocus({ key: k, n: Date.now() }); };
  return (
    <div className="modal-back" role="presentation">
      <div className="modal wide" role="dialog" aria-label="Try out the form">
        <div className="row between"><h2>Try it out</h2><button className="btn small" onClick={onClose}>Close</button></div>
        <div className="small muted">Fill it in as an examiner would, then press Validate. Nothing is saved or sent. Fields that fill themselves in from the binder are left empty here.</div>
        <FormPage url={`/api/forms/templates/${id}/pdf?at=${encodeURIComponent(stamp)}`} fields={fields} step={0} data={data}
          onChange={(k, v) => { const d = { ...data, [k]: v }; setData(d); if (problems) setProblems(find(d, sigs)); }}
          errors={new Map((problems ?? []).filter((p) => p.key).map((p) => [p.key, p.message]))} sigs={sigs}
          onSigned={(w, png) => { const sg = { ...sigs, [w]: png }; setSigs(sg); if (problems) setProblems(find(data, sg)); }}
          grades={['1 – Unsatisfactory', '2 – Below standard', '3 – Standard', '4 – Above standard']} focus={focus} names={{ examiner: 'The examiner', candidate: 'The pilot' }}
          toolbar={<button type="button" className="btn primary" onClick={validate}>Validate</button>} />
        {problems && (problems.length ? <div className="fp-problems" role="alert" aria-label="What to fix"><b style={{ color: 'var(--bad)' }}>{problems.length === 1 ? '1 thing' : `${problems.length} things`} an examiner would be asked to fix</b>
          <ol>{problems.map((p, i) => <li key={i}><button type="button" className="btn link small" onClick={() => setFocus({ key: p.key, n: Date.now() })}>{p.message}</button></li>)}</ol></div>
          : <div className="flash ok" role="status">Everything checks out. An examiner's form would be signed and sent for approval now.</div>)}
      </div>
    </div>
  );
}
