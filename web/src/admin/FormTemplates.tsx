// Check form templates (admins): make a form from the company's own blank PDF form, or as a list of fields in the
// app; name and fix the fields beside a preview of the form; publish it as a locked version; retire old forms.
import { DocLink } from '../DocViewer';
import { createContext, memo, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { api } from '../api';
import { navigate } from '../router';
import { fmtTime, Flash, Loading, useAction, useLoad } from '../ui';
import { openPdf } from '../pdf';
import type { FormField, TagInfo, TrainingItem, Who, Workflow } from '../types';
import { FORMATS, FORMAT_NAMES, OFFICE_STEP, checkAnswers, isOffice, withImplicitRules, type Problem } from '../../../server/src/lib/formRules';
import { FormPage, signedBoxes, type Who as Signer } from './FormPage';
import { checkPages, dismissalOf, SOFT_DPI, type PageSeen, type Review, type PageCheck } from '../../../server/src/lib/formCoverage';

/** Screen pixels per page pixel: more than 1 when the app is shown larger on a big monitor (CSS zoom). Pointer positions
 *  come in screen pixels, the page's own sizes in page pixels. */
const screenPx = (el: HTMLElement) => (el.offsetWidth ? el.getBoundingClientRect().width / el.offsetWidth : 1) || 1;

interface Version { version: number; published_at: string; published_by: string | null; used: number; note: string | null }
interface Tpl {
  id: number; name: string; itemId: number | null; fields: FormField[]; status: 'draft' | 'published' | 'retired'; version: number | null; changed: boolean;
  updatedAt: string | null; pdf: { filename: string; size: number; pages: { w: number; h: number }[] } | null; versions: Version[];
  workflow: Workflow | null; published: FormField[] | null;
  // The page-by-page check: what the app saw on each page of the PDF, and what an admin has decided about each.
  seen?: (Omit<PageSeen, 'boxes'> & { boxes: Found[] })[] | null; review?: Review; soft?: { pages: number[]; dpi: number } | null;
}
/** "pages 1 to 3 and 6" */
const pageList = (ix: number[]) => { const n = ix.map((i) => i + 1); const runs: string[] = []; for (let i = 0; i < n.length; i++) { let j = i; while (n[j + 1] === n[j] + 1) j++; runs.push(j > i + 1 ? `${n[i]} to ${n[j]}` : j > i ? `${n[i]}, ${n[j]}` : `${n[i]}`); i = j; } return `page${n.length > 1 ? 's' : ''} ${runs.length > 1 ? `${runs.slice(0, -1).join(', ')} and ${runs[runs.length - 1]}` : runs[0]}`; };
interface Person { id: number; name: string; role: string; status: string }
const SIGN_ROLES: [string, string][] = [['admin', 'Admin'], ['chief_pilot', 'Chief Pilot'], ['training_captain', 'Training Captain']];
const VIEW_ROLES: [string, string][] = [['chief_pilot', 'Chief Pilot'], ['training_captain', 'Training Captain'], ['auditor', 'Auditor']];
const emptyWho = (): Who => ({ roles: [], tags: [], users: [], candidate: false, outside: false });
export const defaultWorkflow = (): Workflow => ({ steps: [{ name: 'Examiner', who: { roles: ['admin', 'chief_pilot', 'training_captain'], tags: [], users: [] } }], view: { roles: ['admin', 'training_captain'], tags: [], users: [] }, rules: { notAboutSelf: true, differentPeople: true } });

const TYPES: [FormField['type'], string][] = [['text', 'Text'], ['textarea', 'Long text'], ['date', 'Date'], ['select', 'Choice'], ['grade', 'Grade 1 to 4'], ['checkbox', 'Tick box'], ['signature', 'Signature']];
const BINDS: [NonNullable<FormField['bind']>, string][] = [['pilot.name', "Pilot's name"], ['pilot.licenceType', 'Licence type'], ['pilot.licenceNumber', 'Licence number'], ['pilot.base', 'Home base'], ['examiner.name', "Examiner's name"], ['today', "Today's date"]];
/** What an office box can fill itself in with, when the approver opens it in the approval queue. */
const OFFICE_BINDS: [NonNullable<FormField['bind']>, string][] = [['approver.initials', "Approver's initials"], ['approver.name', "Approver's name"], ['today', 'Date of approval']];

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
    const r = await run(() => api.upload<{ id: number; fields: number; pages: number; removed: string[]; toCheck: number }>('/forms/templates/upload', fd));
    if (r) navigate(`/forms/${r.id}?new=${r.fields}&pages=${r.pages}&check=${r.toCheck}${r.removed.length ? '&scripts=1' : ''}`);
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
        <p className="small muted" style={{ margin: 0 }}>Upload the blank form as a PDF. Every page is read: its fillable fields if it has them, and the boxes, lines and tick boxes drawn on each page. A page-by-page check then shows anything that is not set up yet, and the form cannot be published until every page passes. Nothing is offered to examiners until you publish it.</p>
        <label className="field" style={{ maxWidth: 420 }}><span>Name <span className="hint">optional for an upload: the PDF's title is used</span></span><input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. BE20 PPC (company form)" /></label>
        <div className="row">
          <label className="field"><span>Blank form (PDF)</span><input type="file" accept="application/pdf,.pdf" disabled={busy} onChange={(e) => { const f = e.target.files?.[0]; if (f) void upload(f); e.target.value = ''; }} /></label>
          <span className="small muted">or</span>
          <button className="btn" disabled={busy || !name.trim()} onClick={blank}>Make a form in the app</button>
        </div>
        {busy && <div className="small muted" role="status">Checking the file and reading every page of the form. A long form or a scanned one takes up to a minute.</div>}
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
  const [draft, setDraft] = useState<{ name: string; itemId: number | null; fields: FormField[]; workflow?: Workflow; review: Review } | null>(null);
  // Which page's fields the list shows (a long form has hundreds), and the page the preview is asked to show.
  const [listPage, setListPage] = useState<number | 'all' | null>(null);
  const [goto, setGoto] = useState<{ page: number; n: number } | null>(null);
  // Copy and paste of boxes: the box copied, the page the preview shows (where a paste lands), and "repeat".
  const [clip, setClip] = useState<FormField | null>(null);
  const [viewPage, setViewPage] = useState(0);
  const [repeat, setRepeat] = useState<{ n: number; dir: 'across' | 'down'; gap: number } | null>(null);
  const keys = useRef<(e: KeyboardEvent) => void>(() => {});
  useEffect(() => { const on = (e: KeyboardEvent) => keys.current(e); window.addEventListener('keydown', on); return () => window.removeEventListener('keydown', on); }, []);
  const [sel, setSel] = useState<string | null>(null);
  // Drawing a box on the form: for an existing field (its key) or a new one ('new').
  const [drawFor, setDrawFor] = useState<string | null>(null);
  // Boxes move only in moving mode: otherwise a click on the form just picks a box, so nothing shifts by accident.
  const [moving, setMoving] = useState(false);
  // The box whose whole column a change goes to ("All 30 in this column"); any other box changes on its own.
  const [allFor, setAllFor] = useState<string | null>(null);
  // On a form made from a PDF the page is the editor: the list of every box, one card each, is folded away until asked for.
  const [listOpen, setListOpenRaw] = useState(() => localStorage.getItem('pb.formBoxList') === 'open');
  const setListOpen = (o: boolean) => { setListOpenRaw(o); try { localStorage.setItem('pb.formBoxList', o ? 'open' : 'closed'); } catch { /* private mode */ } };
  const [flash, setFlash] = useState<string | null>(() => {
    const q = new URLSearchParams(location.search);
    if (!q.has('new')) return null;
    const n = Number(q.get('new'));
    const pages = Number(q.get('pages')) || 0, check = Number(q.get('check')) || 0;
    return `${n ? `${n} field${n === 1 ? '' : 's'} read from ${pages > 1 ? `all ${pages} pages of ` : ''}the form.${check ? ` ${check} page${check === 1 ? ' needs' : 's need'} a decision from you: see the page-by-page check below.` : pages ? ' Every page passes the page-by-page check.' : ''}` : 'This PDF has no fillable fields, so the app looks for its answer boxes (lines, empty boxes, table cells and tick boxes). Keep the ones that are answers; draw any it missed on the form (Draw a new field), or add fields that are printed on a signing record page after the form.'}${q.get('scripts') ? ' Scripts in the PDF (buttons, date formatting) were taken out.' : ''} Check each field, then publish.`;
  });
  // Answer boxes found on the form (phase 9): suggestions the admin ticks or unticks, then adds as fields.
  const [found, setFound] = useState<{ fields: Found[]; keep: Set<string>; scanned: number; pages: number } | null>(null);
  const [finding, setFinding] = useState(false);
  const autoFind = useRef(new URLSearchParams(location.search).get('new') === '0');
  const { busy, err, run } = useAction();
  const [trying, setTrying] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const asDraft = (x: Tpl) => ({ name: x.name, itemId: x.itemId, fields: x.fields, ...(x.workflow ? { workflow: x.workflow } : {}), review: x.review ?? {} });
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
  // The page-by-page check, run on the changes as they are made (the server runs the same check before publishing).
  const checks = useMemo<PageCheck[]>(() => (t.data?.pdf && draft ? checkPages(t.data.pdf.pages.length, t.data.seen ?? null, draft.fields, draft.review) : []), [t.data, draft]);
  const toggleFound = (k: string) => { if (!found) return; const keep = new Set(found.keep); if (keep.has(k)) keep.delete(k); else keep.add(k); setFound({ ...found, keep }); };
  // A form can have hundreds of fields. Typing in one or dragging its box must not redraw every other row, so each
  // row gets the same handlers every time (they look up the latest state when called) and is drawn again only when
  // its own field changes.
  const dirty = useMemo(() => !!t.data && !!draft && JSON.stringify(asDraft(t.data)) !== JSON.stringify(draft), [t.data, draft]); // eslint-disable-line react-hooks/exhaustive-deps
  const steps = useMemo(() => draft?.workflow?.steps.map((x) => x.name) ?? [], [draft?.workflow]);
  const rowAct = useRef<RowActions>(null!);
  const rowFns = useMemo<RowActions>(() => ({
    select: (k) => rowAct.current.select(k), change: (k, p) => rowAct.current.change(k, p), move: (k, d) => rowAct.current.move(k, d),
    place: (k) => rowAct.current.place(k), remove: (k) => rowAct.current.remove(k),
  }), []);
  if (!t.data || !draft) return <Loading error={t.error} />;
  const tpl = t.data;
  const setField = (key: string, patch: Partial<FormField>) => setDraft((d) => d && { ...d, fields: d.fields.map((f) => (f.key === key ? { ...f, ...patch } : f)) });
  const move = (key: string, d: -1 | 1) => setDraft((x) => {
    if (!x) return x;
    const f = [...x.fields]; const i = f.findIndex((y) => y.key === key); const j = i + d;
    if (i < 0 || j < 0 || j >= f.length) return x;
    [f[i], f[j]] = [f[j], f[i]]; return { ...x, fields: f };
  });
  rowAct.current = {
    select: (k) => setSel(k), change: setField, move,
    place: (k) => { setSel(k); setDrawFor(k); setMoving(true); },
    remove: (k) => setDraft((d) => d && { ...d, fields: d.fields.filter((x) => x.key !== k) }),
  };
  const labelOf = new Map(draft.fields.map((f) => [f.key, f.label]));
  function addField() {
    const used = new Set(draft!.fields.map((f) => f.key));
    let n = draft!.fields.length + 1; while (used.has(`field_${n}`)) n++;
    const f: FormField = { key: `field_${n}`, label: 'New field', type: 'text', required: false };
    setDraft({ ...draft!, fields: [...draft!.fields, f] }); setSel(f.key);
    setTimeout(() => document.getElementById(`field-${f.key}`)?.scrollIntoView({ block: 'center', behavior: 'smooth' }), 50);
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
  const todo = checks.filter((c) => c.state !== 'ok');
  const setReview = (page: number, patch: (r: NonNullable<Review['pages']>[string]) => NonNullable<Review['pages']>[string]) =>
    setDraft({ ...draft, review: { pages: { ...draft.review.pages, [String(page)]: patch(draft.review.pages?.[String(page)] ?? {}) } } });
  /** The boxes seen on a page that are not set up: shown on the form, ticked, ready to add. */
  function reviewOpen(c: PageCheck) {
    const used = new Set(draft!.fields.map((f) => f.key));
    const fields = (c.open as Found[]).map((f) => { let k = f.key, n = 2; while (used.has(k)) k = `${f.key.slice(0, 34)}_${n++}`; used.add(k); return { ...f, key: k }; });
    setFound({ fields, keep: new Set(fields.map((f) => f.key)), scanned: c.scanned ? 1 : 0, pages: tpl.pdf?.pages.length ?? 1 });
    setGoto({ page: c.page, n: Date.now() });
  }
  // ---------- Copy, paste and repeat: boxes are made from one another instead of drawn one by one ----------
  const selField = draft.fields.find((f) => f.key === sel) ?? null;
  /** A new box made from another: its kind, rules and size, with a key and name of its own. What ties a box to
   *  the PDF's own field, or makes it fill itself in, is not copied (two boxes cannot be the same field). */
  function copyOfBox(src: FormField, place: Place, label: string, used: Set<string>): FormField {
    const { pdfName: _a, pdfOption: _b, pdfWidget: _c, copyOf: _d, bind: _e, ...rest } = src;
    const base = (label.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').replace(/^(?![a-z])/, 'f_') || 'field').slice(0, 34);
    let k = base, n = 2; while (used.has(k)) k = `${base}_${n++}`;
    used.add(k);
    return { ...rest, key: k, label: label.slice(0, 120), place };
  }
  /** "Session 1 mark" → "Session 2 mark"; a name with no number gets one. */
  const nextName = (label: string, by: number) => { const m = /^(.*?)(\d+)(\D*)$/.exec(label); return m ? `${m[1]}${Number(m[2]) + by}${m[3]}` : `${label} ${by + 1}`; };
  /** The next name in step that no box has yet: pasting twice gives "#2" and "#3", not two "#2". */
  const freshName = (label: string) => { const taken = new Set(draft!.fields.map((f) => f.label)); let by = 1; while (taken.has(nextName(label, by)) && by < 500) by++; return nextName(label, by); };
  /** A box pasted under another goes on down the page past boxes already there, so it never lands on top of one. */
  const below = (src: Place, at: Place): Place => {
    let pl = inPage({ ...src, page: at.page, x: at.x, y: at.y - src.h - 2 });
    for (let i = 0; i < 60 && draft!.fields.some((f) => f.place?.page === pl.page && Math.abs(f.place.x - pl.x) < 1 && Math.abs(f.place.y - pl.y) < 1); i++) {
      const next = inPage({ ...pl, y: pl.y - src.h - 2 });
      if (next.y === pl.y) break; // the foot of the page
      pl = next;
    }
    return pl;
  };
  const inPage = (pl: Place): Place => { const pg = tpl.pdf!.pages[pl.page]; const r = (v: number) => Math.round(v * 10) / 10; return { ...pl, x: r(Math.min(Math.max(0, pl.x), pg.w - pl.w)), y: r(Math.min(Math.max(0, pl.y), pg.h - pl.h)) }; };
  function paste() {
    if (!clip?.place || !tpl.pdf) return;
    const used = new Set(draft!.fields.map((f) => f.key));
    // Under the box it was copied from (or under the selected box); on another page, in the same spot.
    const anchor = selField?.place && selField.place.page === viewPage ? selField.place : clip.place.page === viewPage ? clip.place : null;
    const place = anchor ? below(clip.place, { ...anchor, page: viewPage }) : inPage({ ...clip.place, page: viewPage });
    const f = copyOfBox(clip, place, freshName(clip.label), used);
    setDraft({ ...draft!, fields: [...draft!.fields, f] }); setSel(f.key); setListPage(place.page);
    setFlash(`Pasted “${f.label}”. Drag it into place and check its name.`);
  }
  function pasteSettings() {
    if (!clip || !selField) return;
    const { key: _k, label: _l, place: _p, pdfName: _a, pdfOption: _b, pdfWidget: _c, copyOf: _d, bind: _e, ...settings } = clip;
    const cleared = { options: undefined, format: undefined, pattern: undefined, patternHint: undefined, notFuture: undefined, after: undefined, requiredIf: undefined, group: undefined, dateStyle: undefined, signer: undefined };
    setField(selField.key, { ...cleared, ...settings });
    setFlash(`“${selField.label}” now has the kind and rules of “${clip.label}”.`);
  }
  function doRepeat() {
    if (!selField?.place || !repeat || !tpl.pdf) return;
    const used = new Set(draft!.fields.map((f) => f.key));
    const o = selField.place, pg = tpl.pdf.pages[o.page];
    const made: FormField[] = [];
    const taken = new Set(draft!.fields.map((f) => f.label));
    for (let i = 1; i <= repeat.n; i++) {
      const place = repeat.dir === 'across' ? { ...o, x: o.x + i * (o.w + repeat.gap) } : { ...o, y: o.y - i * (o.h + repeat.gap) };
      if (place.x + place.w > pg.w + 0.5 || place.y < -0.5) break; // off the page: stop there
      let by = i; while (taken.has(nextName(selField.label, by)) && by < 500) by++;
      const label = nextName(selField.label, by); taken.add(label);
      made.push(copyOfBox(selField, inPage(place), label, used));
    }
    setDraft({ ...draft!, fields: [...draft!.fields, ...made] });
    setFlash(made.length ? `${made.length} box${made.length === 1 ? '' : 'es'} made from “${selField.label}”, ${repeat.dir === 'across' ? 'side by side' : 'one under another'}.${made.length < repeat.n ? ' The rest would have been off the page.' : ''} Check their names.` : 'There is no room on the page for another box that way.');
    setRepeat(null);
  }
  keys.current = (e) => {
    const el = e.target as HTMLElement | null;
    if (!tpl.pdf || trying || publishing || (el && /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)) || !(e.ctrlKey || e.metaKey) || window.getSelection()?.toString()) return;
    const k = e.key.toLowerCase();
    if (k === 'c' && selField?.place) { setClip(selField); setFlash(`Copied “${selField.label}”. Paste with Ctrl+V.`); e.preventDefault(); }
    else if (k === 'v' && clip) { e.preventDefault(); if (e.shiftKey) pasteSettings(); else paste(); }
    else if (k === 'd' && selField?.place) { e.preventDefault(); const used = new Set(draft!.fields.map((f) => f.key)); const f = copyOfBox(selField, below(selField.place, selField.place), freshName(selField.label), used); setDraft({ ...draft!, fields: [...draft!.fields, f] }); setSel(f.key); }
  };
  // The picked box's column: boxes lined up under it, of the same kind and size (the Mark boxes of rows 1 to 30).
  const column = selField ? columnFor(draft.fields, selField) : [];
  const toColumn = !!selField && allFor === selField.key && column.length >= 3;
  /** A change made once for the whole column. What names another box ("needed when the Mark is U") names the box on
   *  each one's own row; a tick-one group stays on the picked box, since every row has a group of its own. */
  const changeColumn = (p: Partial<FormField>) => setDraft((d) => {
    if (!d || !selField) return d;
    const keys = new Set(column.map((f) => f.key));
    return { ...d, fields: d.fields.map((f) => {
      if (!keys.has(f.key)) return f;
      if (f.key === selField.key) return { ...f, ...p };
      const { group: _g, label: _l, place: _p, ...rest } = p;
      const q: Partial<FormField> = { ...rest };
      if (p.requiredIf) q.requiredIf = { ...p.requiredIf, key: onRowOf(d.fields, p.requiredIf.key, f) };
      if (p.after) q.after = onRowOf(d.fields, p.after, f);
      return { ...f, ...q };
    }) };
  });
  const shownPage = listPage ?? (tpl.pdf && tpl.pdf.pages.length > 1 && draft.fields.length > 60 ? 0 : 'all');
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
    if (r) { setFlash(`New edition read: ${r.fields.length} fields on ${r.pdf?.pages.length ?? 1} page${r.pdf?.pages.length === 1 ? '' : 's'}. Names and settings you gave fields that are still there were kept. Go through the page-by-page check, then publish.`); t.reload(); }
  }
  const itemsList = items.data?.filter((i) => i.active) ?? [];
  const pageChecks = <ol className="page-checks">{checks.map((c) => (
            <li key={c.page} className={c.state === 'ok' ? 'done' : 'todo'} data-state={c.state} aria-label={`Page ${c.page + 1}`}>
              <b>Page {c.page + 1}</b>
              <span className={c.state === 'ok' ? 'small muted' : 'badge b-due30'}>{c.state === 'ok' ? 'Ready' : c.state === 'open' ? `${c.open.length} not set up` : c.state === 'empty' ? 'No boxes' : 'Not read'}</span>
              <span className="small say">{c.say}</span>
              <button className="btn small" onClick={() => { setGoto({ page: c.page, n: Date.now() }); setListPage(c.page); }}>Show page</button>
              {c.state === 'open' && <>
                <button className="btn small primary" onClick={() => reviewOpen(c)}>Review the {c.open.length} box{c.open.length === 1 ? '' : 'es'}</button>
                <button className="btn small" title="Headings, shaded bands and other boxes nobody writes in" onClick={() => { setFound(null); setReview(c.page, (r) => ({ ...r, dismissed: [...(r.dismissed ?? []), ...c.open.map((b) => dismissalOf(b.place))] })); }}>{c.open.length === 1 ? 'It is not an answer box' : 'They are not answer boxes'}</button>
              </>}
              {c.state === 'empty' && <button className="btn small" onClick={() => setReview(c.page, (r) => ({ ...r, ok: true }))}>Nothing to fill in on this page</button>}
              {c.state === 'unread' && <button className="btn small" onClick={() => setReview(c.page, (r) => ({ ...r, ok: true }))}>I checked this page by eye</button>}
              {c.state === 'ok' && (c.confirmed || !!draft.review.pages?.[String(c.page)]?.dismissed?.length) && <button className="btn link small" onClick={() => setReview(c.page, () => ({}))}>Undo my decision</button>}
            </li>
  ))}</ol>;
  return (
    <>
      <button className="btn link" onClick={() => navigate('/forms')}>‹ All check forms</button>
      <Flash msg={flash} onClose={() => setFlash(null)} />
      {err && <div className="flash err">{err}</div>}
      <section className="card col">
        <div className="row between">
          <div className="col" style={{ gap: 4 }}>
            <h1>{tpl.name}</h1>
            <div className="small muted">{statusText(tpl)}{tpl.pdf ? ` · made from ${tpl.pdf.filename}` : ' · made in the app'}{tpl.pdf && checks.length > 0 && !todo.length ? ` · ${checks.length === 1 ? 'The page is' : `All ${checks.length} pages`} ready` : ''}</div>
          </div>
          <div className="row" style={{ gap: 8 }}>
            {tpl.pdf && <button className="btn" disabled={!draft.fields.some((f) => f.place)} onClick={() => setTrying(true)}>Try it out</button>}
            <button className="btn" disabled={busy || !dirty} onClick={save}>Save changes</button>
            {tpl.status !== 'retired' && <button className="btn primary" disabled={busy || dirty || todo.length > 0 || (!!tpl.version && !tpl.changed)} title={dirty ? 'Save first' : todo.length ? `Settle ${pageList(todo.map((c) => c.page))} in the page-by-page check first` : undefined} onClick={() => (tpl.version ? setPublishing(true) : void publish())}>{tpl.version ? `Publish version ${tpl.version + 1}` : 'Publish'}</button>}
            <details className="more-menu">
              <summary className="btn" role="button" aria-label="More">More ▾</summary>
              <div className="more-menu-list" role="menu">
                {tpl.pdf && <label className="btn" role="menuitem" style={{ cursor: 'pointer' }}>Upload a new edition<input type="file" accept="application/pdf,.pdf" hidden disabled={busy} onChange={(e) => { const f = e.target.files?.[0]; if (f) void replacePdf(f); e.target.value = ''; }} /></label>}
                {tpl.status === 'retired' ? <button className="btn" role="menuitem" disabled={busy} onClick={() => act('restore')}>Bring back</button>
                  : tpl.version ? <button className="btn danger" role="menuitem" disabled={busy} onClick={() => act('retire')}>Retire</button>
                  : <button className="btn danger" role="menuitem" disabled={busy} onClick={remove}>Delete draft</button>}
              </div>
            </details>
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
        <details className="fold" open={!draft.workflow || undefined}>
        <summary>
          <span className="col grow" style={{ gap: 2 }}><h2>Who signs it and who sees it</h2>
            {draft.workflow && <span className="small muted">{workflowSays(draft.workflow, tags.data ?? [], people.data ?? [])}</span>}</span>
          <span className="btn small fold-open">Change who signs</span><span className="btn small fold-close">Close</span>
        </summary>
        <div className="col" style={{ marginTop: 12 }}>
        {!draft.workflow ? (
          <div className="row between">
            <span className="small">One step: any examiner fills and signs it, and the pilot may sign on the same tablet. Completed forms are seen by whoever sees the pilot's documents. (This form was set up before sign-off steps.)</span>
            <button className="btn small" onClick={() => setDraft({ ...draft, workflow: defaultWorkflow() })}>Set up steps and permissions</button>
          </div>
        ) : (
          <StepsEditor wf={draft.workflow} tags={tags.data ?? []} people={(people.data ?? []).filter((p) => p.role !== 'pilot' && p.status !== 'disabled')}
            onChange={(workflow) => setDraft({ ...draft, workflow, fields: draft.fields.map((f) => (!isOffice(f) && (f.step ?? 0) >= workflow.steps.length ? { ...f, step: workflow.steps.length - 1 } : f)) })} />
        )}
        </div>
        </details>
      </section>

      {tpl.pdf && (
        <section className="card col" aria-label="Page-by-page check">
          <div className="row between">
            <h2>Page-by-page check</h2>
            <span className={todo.length ? 'badge b-due30' : 'small muted'} role="status">{todo.length ? `${todo.length} of ${checks.length} page${checks.length === 1 ? '' : 's'} not ready` : `All ${checks.length} page${checks.length === 1 ? '' : 's'} ready`}</span>
          </div>
          {todo.length > 0 && <p className="small muted" style={{ margin: 0 }}>Every page of the PDF is read twice: its fillable fields, and the boxes, lines and tick boxes the page itself shows. A box seen on the page that is not set up is listed here, so nothing is left out without you knowing. The form can be published only when every page is ready.</p>}
          {tpl.soft && <div className="flash warn" role="note">The pages of this PDF ({pageList(tpl.soft.pages)}) are pictures at about {tpl.soft.dpi} dots per inch, so the form looks soft on screen and in the filed copy (sharp is {SOFT_DPI} or more). The app shows them as sharp as the file allows. For a crisp form, save it as a PDF straight from the original document (Word: Save as PDF), not from a scan or a picture, and upload it as a new edition.</div>}
          {todo.length > 0 ? pageChecks : <details className="fold-plain"><summary className="small">Show each page</summary>{pageChecks}</details>}
        </section>
      )}
      <AllFields.Provider value={draft.fields}>
      <div className={`form-edit${tpl.pdf && !listOpen ? ' list-folded' : ''}`}>
        <section className="card col form-edit-fields">
          <div className="row between"><h2>Fields ({draft.fields.length})</h2>
            {tpl.pdf && tpl.pdf.pages.length > 1 && <label className="row small" style={{ gap: 6 }}>Show
              <select aria-label="Show the fields of" value={String(shownPage)} onChange={(e) => { const v = e.target.value === 'all' ? 'all' as const : Number(e.target.value); setListPage(v); if (v !== 'all') setGoto({ page: v, n: Date.now() }); }}>
                {tpl.pdf.pages.map((_, i) => <option key={i} value={i}>Page {i + 1} ({draft.fields.filter((f) => f.place?.page === i).length})</option>)}
                {draft.fields.some((f) => !f.place) && <option value="-1">Not on the form ({draft.fields.filter((f) => !f.place).length})</option>}
                <option value="all">All pages ({draft.fields.length})</option>
              </select></label>}
            <button className="btn small" onClick={addField}>Add a field</button></div>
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
                      <span><b>{f.label}</b> <span className="small muted">{TYPES.find(([v]) => v === f.type)?.[1]}{f.bind ? `, ${[...(isOffice(f) ? OFFICE_BINDS : BINDS)].find(([v]) => v === f.bind)?.[1]?.toLowerCase() ?? ''}` : ''}{isOffice(f) ? ', office use' : ''}{f.signer ? `, signed by the ${f.signer === 'candidate' ? 'pilot' : 'examiner'}` : ''} · {found.pages > 1 ? `page ${f.place.page + 1}, ` : ''}{f.why}</span></span>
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
          {tpl.pdf && draft.fields.length > 0 && !listOpen ? (
            <div className="col" style={{ gap: 10 }}>
              <PartsList fields={draft.fields} page={viewPage} pages={tpl.pdf.pages.length} steps={steps} sel={sel}
                onPart={(f) => { setSel(f.key); setAllFor(f.key); }} onBox={(k) => { setSel(k); setAllFor(null); }} />
              <div><button className="btn small" onClick={() => setListOpen(true)}>Show every box as a list</button></div>
            </div>
          ) : <>
          {tpl.pdf && draft.fields.length > 0 && <div><button className="btn link small" onClick={() => setListOpen(false)}>Hide the list</button></div>}
          {draft.fields.map((f, i) => (shownPage !== 'all' && (f.place?.page ?? -1) !== shownPage && sel !== f.key ? null :
            <FieldRow key={f.key} f={f} i={i} last={i === draft.fields.length - 1} selected={sel === f.key} fromPdf={!!tpl.pdf} steps={steps}
              fns={rowFns} drawing={drawFor === f.key} copyLabel={f.copyOf ? labelOf.get(f.copyOf) ?? f.copyOf : undefined} />
          ))}
          </>}
        </section>
        {tpl.pdf && (
          <section className="card col form-edit-pdf">
            <div className="row between"><h2>The form</h2>
              {!moving && <button className="btn small" onClick={() => setMoving(true)}>Move or add boxes</button>}
            </div>
            {moving && (
              <div className="move-bar col" role="toolbar" aria-label="Moving boxes">
                <div className="row between" style={{ gap: 8 }}>
                  <b className="small">Moving boxes</b>
                  <button className="btn small primary" onClick={() => { setMoving(false); setDrawFor(null); setRepeat(null); }}>Done moving</button>
                </div>
                <div className="row" style={{ gap: 6 }}>
                  {drawFor ? <>
                    <span className="small" role="status"><b>Drag on the form</b> to draw the box for {drawFor === 'new' ? 'a new field' : `“${draft.fields.find((f) => f.key === drawFor)?.label}”`}, or click to put a one-line box there.</span>
                    <button className="btn small" onClick={() => setDrawFor(null)}>Cancel</button>
                  </> : <>
                    <button className="btn small" onClick={() => setDrawFor('new')}>Draw a new box</button>
                    <button className="btn small" disabled={finding || busy} onClick={() => void find()}>{finding ? 'Looking…' : 'Find the answer boxes'}</button>
                  </>}
                </div>
                <div className="row" style={{ gap: 6 }}>
                  <button className="btn small" disabled={!selField?.place} title="Ctrl+C" onClick={() => { setClip(selField); setFlash(`Copied “${selField!.label}”.`); }}>Copy box</button>
                  <button className="btn small" disabled={!clip?.place} title="Ctrl+V: a new box with the same kind, rules and size" onClick={paste}>Paste</button>
                  <button className="btn small" disabled={!clip || !selField || clip.key === selField.key} title="Ctrl+Shift+V: gives the selected box the kind and rules of the copied one; its name and place stay" onClick={pasteSettings}>Paste settings only</button>
                  <button className="btn small" disabled={!selField?.place} aria-expanded={!!repeat} onClick={() => setRepeat(repeat ? null : { n: 4, dir: 'across', gap: 0 })}>Repeat…</button>
                </div>
                <span className="tiny">{selField ? <>Picked: <b>{selField.label}</b>. Drag it, drag its corner to resize it, or use the arrow keys.</> : 'Click a box to pick it, then drag it.'}{clip ? <> · Copied: {clip.label}</> : null}</span>
              </div>
            )}
            {repeat && selField?.place && (
              <div className="row found" style={{ flexDirection: 'row', alignItems: 'flex-end', gap: 8 }} role="group" aria-label="Repeat the selected box">
                <label className="field" style={{ width: 90 }}><span>More boxes</span><input type="number" min={1} max={60} value={repeat.n} onChange={(e) => setRepeat({ ...repeat, n: Math.max(1, Math.min(60, Number(e.target.value) || 1)) })} /></label>
                <label className="field"><span>Going</span><select value={repeat.dir} onChange={(e) => setRepeat({ ...repeat, dir: e.target.value as 'across' | 'down' })}><option value="across">Across (a row)</option><option value="down">Down (a column)</option></select></label>
                <label className="field" style={{ width: 110 }}><span>Gap <span className="hint">points</span></span><input type="number" min={0} max={200} step={0.5} value={repeat.gap} onChange={(e) => setRepeat({ ...repeat, gap: Math.max(0, Number(e.target.value) || 0) })} /></label>
                <button className="btn small primary" onClick={doRepeat}>Make {repeat.n} more</button>
                <button className="btn small" onClick={() => setRepeat(null)}>Cancel</button>
                <span className="tiny muted" style={{ flexBasis: '100%' }}>Each new box is the same size, kind and rules as “{selField.label}”, evenly spaced, and named in step (Session 1, Session 2, …).</span>
              </div>
            )}
            <FormPreview id={id} moving={moving} stamp={tpl.updatedAt ?? ''} pages={tpl.pdf.pages} fields={draft.fields} sel={sel} drawFor={drawFor} onDrawn={drawn} onCancelDraw={() => setDrawFor(null)}
              found={found ? found.fields.map((f) => ({ key: f.key, label: f.label, type: f.type, place: f.place, keep: found.keep.has(f.key) })) : []} onToggleFound={toggleFound}
              onPlace={(k, place) => setField(k, { place })}
              goto={goto} onPageShown={(pg) => { setViewPage(pg); if (listPage !== 'all' && shownPage !== 'all') setListPage(pg); }}
              onSelect={(k, scroll = true) => { setSel(k); if (scroll && listOpen) setTimeout(() => document.getElementById(`field-${k}`)?.scrollIntoView({ block: 'center', behavior: 'smooth' }), 30); }}
              also={toColumn ? column.map((f) => f.key) : undefined}
              picked={selField?.place && !moving && !drawFor ? <BoxSay f={selField} steps={steps} onChange={(p) => (toColumn ? changeColumn(p) : setField(selField.key, p))}
                onRename={(label) => setField(selField.key, { label })} column={column.length >= 3 ? column.length : 0} toColumn={toColumn} onScope={(all) => setAllFor(all ? selField.key : null)}
                onClose={() => setSel(null)} onRemove={() => { rowAct.current.remove(selField.key); setSel(null); }}
                onShowInList={() => { setListOpen(true); setListPage('all'); setTimeout(() => document.getElementById(`field-${selField.key}`)?.scrollIntoView({ block: 'center', behavior: 'smooth' }), 50); }} /> : null} />
            <div className="tiny muted">{moving ? 'Zoom with − and +, Ctrl and the mouse wheel, or a pinch. Shift with an arrow key moves 10 points; Alt with an arrow key resizes.' : 'Click a box to see its settings. To move a box, press “Move or add boxes”.'}</div>
          </section>
        )}
      </div>
      </AllFields.Provider>

      {trying && tpl.pdf && <TryOut id={id} stamp={tpl.updatedAt ?? ''} fields={draft.fields} onClose={() => setTrying(false)} />}
      {publishing && <PublishBox version={(tpl.version ?? 0) + 1} changes={changesOf(tpl.published ?? [], draft.fields)} busy={busy} err={err} onCancel={() => setPublishing(false)} onPublish={(n) => void publish(n)} />}
      {tpl.versions.length > 0 && (
        <section className="card">
          <h2>Published versions</h2>
          <table className="list"><thead><tr><th>Version</th><th>Published</th><th>By</th><th>Filled</th><th>What changed</th><th /></tr></thead>
            <tbody>{tpl.versions.map((v) => (
              <tr key={v.version}><td>v{v.version}{v.version === tpl.version && tpl.status !== 'retired' ? ' (in use)' : ''}</td><td className="small">{fmtTime(v.published_at)}</td><td className="small">{v.published_by ?? 'Set up with the app'}</td>
                <td className="small">{v.used} time{v.used === 1 ? '' : 's'}</td><td className="small">{v.note ?? ''}</td>
                <td>{tpl.pdf && <DocLink className="btn small" href={`/api/forms/templates/${id}/pdf?version=${v.version}`}>Blank form</DocLink>}</td></tr>
            ))}</tbody>
          </table>
          <div className="tiny muted">A published version is never changed. Forms already filled keep the version they used.</div>
        </section>
      )}
    </>
  );
}

/** What changes with a box's kind: a date's parts, a signature's signer, a choice's first options. */
const kindPatch = (f: FormField, type: FormField['type']): Partial<FormField> => ({ type, ...(type !== 'date' ? { datePart: undefined, partOf: undefined } : {}), ...(type === 'signature' ? { signer: f.signer ?? 'examiner', bind: undefined } : { signer: undefined }), ...(type === 'select' && !f.options?.length ? { options: ['Yes', 'No'] } : {}) });
/** Who fills a box in: a sign-off step, or the office. The approver's details are for office boxes only; an office
 *  date is the date of approval. */
function stepPatch(f: FormField, step: number | undefined): Partial<FormField> {
  const toOffice = step === OFFICE_STEP, fromOffice = isOffice(f) && step !== OFFICE_STEP;
  return { step, ...(toOffice ? { bind: f.type === 'date' ? 'today' : /initials?/i.test(f.label) ? 'approver.initials' : undefined, ...(f.type === 'date' ? { notFuture: true } : {}) } : fromOffice ? { bind: f.bind === 'today' && f.type === 'date' ? 'today' : undefined } : {}) };
}

/** The boxes lined up with this one on its page: same kind, same left edge and width (a table's column). */
function columnOf(fields: FormField[], f: FormField): FormField[] {
  const p = f.place;
  if (!p || f.copyOf || f.partOf) return [];
  return fields.filter((x) => x.place && x.place.page === p.page && x.type === f.type && !x.copyOf && !x.partOf
    && Math.abs(x.place.x - p.x) < 3 && Math.abs(x.place.w - p.w) < 3 && Math.abs(x.place.h - p.h) < Math.max(3, p.h * 0.5));
}
/** The column a box belongs to, as the page's parts cut it (so a box is in one column only, and picking a part or a box
 *  of it gives the same boxes). Worked out once per page for each version of the fields. */
const partsCache = new WeakMap<FormField[], Map<number, FormField[][]>>();
function columnFor(fields: FormField[], f: FormField): FormField[] {
  if (!f.place) return [];
  let byPage = partsCache.get(fields);
  if (!byPage) partsCache.set(fields, byPage = new Map());
  let cols = byPage.get(f.place.page);
  if (!cols) byPage.set(f.place.page, cols = partsOf(fields, f.place.page).cols);
  return cols.find((c) => c.some((x) => x.key === f.key)) ?? [];
}
/** The box in `key`'s column that sits on the same row as `target` (row 7's Mark for row 7's Comments). */
function onRowOf(fields: FormField[], key: string, target: FormField): string {
  const ref = fields.find((x) => x.key === key);
  const col = ref ? columnFor(fields, ref) : [];
  if (col.length < 2 || !target.place) return key;
  const t = target.place, mid = (q: NonNullable<FormField['place']>) => q.y + q.h / 2;
  return [...col].sort((a, b) => Math.abs(mid(a.place!) - mid(t)) - Math.abs(mid(b.place!) - mid(t)))[0].key;
}
/** A page cut into its parts: each column of 3 or more boxes (a table's Mark column, rows 1 to 30) is one part, top to
 *  bottom, and the boxes in no column are "other boxes". A part is changed at once from its top box with "All N". */
export function partsOf(fields: FormField[], page: number): { cols: FormField[][]; rest: FormField[] } {
  const top = (a: FormField, b: FormField) => (b.place!.y + b.place!.h) - (a.place!.y + a.place!.h) || a.place!.x - b.place!.x;
  const onPage = fields.filter((f) => f.place?.page === page).sort(top);
  const used = new Set<string>(); const cols: FormField[][] = [];
  for (const f of onPage) {
    if (used.has(f.key)) continue;
    const c = columnOf(fields, f).filter((x) => !used.has(x.key)).sort(top);
    if (c.length >= 3) { cols.push(c); c.forEach((x) => used.add(x.key)); }
  }
  const row = (c: FormField[]) => Math.round((c[0].place!.y + c[0].place!.h) / 12);
  cols.sort((a, b) => row(b) - row(a) || a[0].place!.x - b[0].place!.x);
  return { cols, rest: onPage.filter((f) => !used.has(f.key)) };
}
/** A column's name from its boxes' names: "Simulator session 1–5: date" when only a number changes, "Mark column" when
 *  the rows end the same way ("1. Take-off: mark", "2. Landing: mark"), else the top name and how many more. */
export function partName(col: FormField[]): { name: string; span?: string } {
  const ls = col.map((f) => f.label);
  let pre = ls.reduce((a, l) => { let i = 0; while (i < a.length && a[i] === l[i]) i++; return a.slice(0, i); });
  let suf = ls.reduce((a, l) => { let i = 0; while (i < a.length && a[a.length - 1 - i] === l[l.length - 1 - i]) i++; return a.slice(a.length - i); });
  while (/\d$/.test(pre)) pre = pre.slice(0, -1);
  while (/^\d/.test(suf)) suf = suf.slice(1);
  const mids = ls.map((l) => l.slice(pre.length, l.length - suf.length));
  if (mids.every((m) => /^\d+$/.test(m))) return { name: `${pre}${mids[0]}–${mids[mids.length - 1]}${suf}`.trim() };
  const span = `“${ls[0]}” to “${ls[ls.length - 1]}”`;
  const end = suf.replace(/^[^A-Za-z0-9]+/, '').trim();
  if (end.length >= 3 && /^[^A-Za-z0-9]/.test(suf)) return { name: `${end[0].toUpperCase()}${end.slice(1)} column`, span };
  return { name: `${ls[0]} and ${ls.length - 1} more below`, span: `down to “${ls[ls.length - 1]}”` };
}
/** The way most of a column's boxes are set up: the box to show for the part, and how many boxes differ from it. */
export function usualOf(col: FormField[]): { f: FormField; odd: number } {
  let best = col[0], most = 0;
  for (const f of col) { const n = col.filter((x) => sameAs(x, f)).length; if (n > most) { most = n; best = f; } }
  return { f: best, odd: col.length - most };
}
/** What a part's boxes are, said short: "a date, filled in by the examiner, must be filled in". */
function partSays(f: FormField, steps: string[]): string {
  const kind = SAY_KIND.find(([v]) => v === f.type)?.[1] ?? f.type;
  const who = f.type === 'signature' ? (f.signer === 'candidate' ? 'signed by the pilot' : 'signed by the examiner')
    : isOffice(f) ? 'filled in by the office' : `filled in by the ${(steps.length ? steps : ['Examiner'])[f.step ?? 0] ?? 'Examiner'}`;
  const need = f.requiredIf ? 'needed only sometimes' : f.required ? 'must be filled in' : 'can be left empty';
  return `${kind}, ${who.replace(/the (\w)/, (_, c: string) => `the ${c.toLowerCase()}`)}, ${need}`;
}
/** Set up the same way: what the picked-box sentence changes, so "differs" means a word there would read differently. */
const sameAs = (a: FormField, b: FormField) => a.type === b.type && !!a.required === !!b.required && (a.step ?? 0) === (b.step ?? 0)
  && (a.bind ?? '') === (b.bind ?? '') && (a.signer ?? '') === (b.signer ?? '') && !!a.requiredIf === !!b.requiredIf && (a.format ?? '') === (b.format ?? '');
/** The parts of the page on screen, under the form when the box list is folded: a short list instead of every box. */
function PartsList({ fields, page, pages, steps, sel, onPart, onBox }: {
  fields: FormField[]; page: number; pages: number; steps: string[]; sel: string | null; onPart: (f: FormField) => void; onBox: (k: string) => void;
}) {
  const { cols, rest } = partsOf(fields, page);
  if (!cols.length && !rest.length) return <p className="small muted" style={{ margin: 0 }}>No boxes on page {page + 1} yet.</p>;
  return (
    <div className="col parts" style={{ gap: 6 }} role="region" aria-label={`Parts of page ${page + 1}`}>
      <div className="small muted">{pages > 1 ? `Page ${page + 1}: ` : ''}{cols.length ? `${cols.length} column${cols.length === 1 ? '' : 's'} of boxes${rest.length ? ` and ${rest.length} other box${rest.length === 1 ? '' : 'es'}` : ''}. Pick a column to change all its boxes at once.` : 'Click a box on the form, or below, to see and change it.'}</div>
      {cols.length > 0 && <ul className="parts-list">{cols.map((c) => {
        const { f, odd } = usualOf(c), nm = partName(c);
        const on = c.some((x) => x.key === sel);
        return <li key={c[0].key}><button type="button" className={`part${on ? ' on' : ''}`} aria-pressed={on} onClick={() => onPart(f)}>
          <b>{nm.name}</b>{nm.span && <span className="small muted">{nm.span}</span>} <span className="small muted">{c.length} boxes · {odd ? 'most are ' : ''}{partSays(f, steps)}</span>
          {odd > 0 && <span className="badge b-due30">{odd} set up differently</span>}
        </button></li>;
      })}</ul>}
      {rest.length > 0 && (cols.length ? <details className="fold-plain"><summary className="small">Other boxes on this page ({rest.length})</summary><OtherBoxes rest={rest} sel={sel} onBox={onBox} /></details>
        : <OtherBoxes rest={rest} sel={sel} onBox={onBox} />)}
    </div>
  );
}
function OtherBoxes({ rest, sel, onBox }: { rest: FormField[]; sel: string | null; onBox: (k: string) => void }) {
  return <ul className="parts-other">{rest.map((f) => <li key={f.key}><button type="button" className={`btn link small${f.key === sel ? ' on' : ''}`} aria-pressed={f.key === sel} onClick={() => onBox(f.key)}>{f.label}</button></li>)}</ul>;
}
/** A box's kind as said in a sentence ("It is a line of text"). */
const SAY_KIND: [FormField['type'], string][] = [['text', 'a line of text'], ['textarea', 'a longer text'], ['date', 'a date'], ['select', 'a choice from a list'], ['grade', 'a grade, 1 to 4'], ['checkbox', 'a tick box'], ['signature', 'a signature']];
/** The box picked on the form, said as a sentence beside it: the few things most boxes need, each a word to change.
 *  The rarer checks are one click further, and every box's full card is still in the list. */
function BoxSay({ f, steps, onChange, onRename, column, toColumn, onScope, onClose, onRemove, onShowInList }: {
  f: FormField; steps: string[]; onChange: (p: Partial<FormField>) => void; onRename: (label: string) => void; column: number; toColumn: boolean; onScope: (all: boolean) => void;
  onClose: () => void; onRemove: () => void; onShowInList: () => void;
}) {
  const all = useContext(AllFields);
  const office = isOffice(f);
  const binds = (office ? OFFICE_BINDS : BINDS).filter(([v]) => (f.type === 'date') === (v === 'today'));
  const canBind = ['text', 'date'].includes(f.type) && !f.partOf;
  const owner = f.partOf ? all.find((x) => x.key === f.partOf) : undefined;
  const pick = (label: string, value: string, opts: [string, string][], set: (v: string) => void, disabled = false) => (
    <select className="say-pick" aria-label={label} value={value} disabled={disabled} onChange={(e) => set(e.target.value)}>
      {opts.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>);
  const stepOpts: [string, string][] = [...(steps.length ? steps : ['Examiner']).map((n, k): [string, string] => [String(k), `the ${n}`]), ...(f.type !== 'signature' ? [[String(OFFICE_STEP), 'the office, at approval'] as [string, string]] : [])];
  const other = f.requiredIf ? all.find((x) => x.key === f.requiredIf!.key) : undefined;
  return (
    <div className="col" style={{ gap: 10 }}>
      <div className="row between" style={{ gap: 8, flexWrap: 'nowrap' }}>
        <input className="say-name" aria-label="Name of the box" value={f.label} onChange={(e) => onRename(e.target.value)} />
        <button type="button" className="btn link small" onClick={onClose}>Close</button>
      </div>
      {column > 0 && <div className="say-scope" role="group" aria-label="Change which boxes">
        <span className="small">One of {column} boxes in this column. Change</span>
        <div className="seg"><button type="button" aria-pressed={!toColumn} onClick={() => onScope(false)}>Only this box</button><button type="button" aria-pressed={toColumn} onClick={() => onScope(true)}>All {column}</button></div>
        {toColumn && <span className="tiny muted" style={{ flexBasis: '100%' }}>Each change below goes to all {column}, shown in blue on the form. Names stay as they are, and “needed when” points at the box on each one's own row.</span>}
      </div>}
      {f.copyOf ? <p className="small" style={{ margin: 0 }}>It shows the answer of “{all.find((x) => x.key === f.copyOf)?.label ?? f.copyOf}” again, so nothing is typed here.</p>
      : f.partOf ? <p className="small" style={{ margin: 0 }}>It is the {f.datePart} of “{owner?.label ?? 'a date'}”, typed in this box and checked with that date.</p>
      : <p className="say" style={{ margin: 0 }}>
        It is {pick('What goes in it', f.type, SAY_KIND, (v) => onChange(kindPatch(f, v as FormField['type'])), !!f.pdfName && f.type === 'signature')}
        {f.type === 'signature'
          ? <>, signed by {pick('Signed by', f.signer ?? 'examiner', [['examiner', steps.length > 1 ? "the step's signer" : 'the examiner'], ['candidate', 'the pilot, in person']], (v) => onChange({ signer: v as 'examiner' | 'candidate' }))}{steps.length > 1 && f.signer !== 'candidate' && <> at {pick('Filled in by', String(f.step ?? 0), stepOpts, (v) => onChange(stepPatch(f, Number(v) || undefined)))}</>}.</>
          : <>, filled in by {pick('Filled in by', String(f.step ?? 0), stepOpts, (v) => onChange(stepPatch(f, Number(v) || undefined)))}.</>}
        {' '}{f.requiredIf ? <>It is needed only when “{other?.label ?? 'another box'}” {f.requiredIf.is ? `is ${f.requiredIf.is}` : other?.type === 'checkbox' ? 'is ticked' : 'is filled in'}.</>
          : <>It {pick('Must it be filled in', f.required ? 'yes' : 'no', [['yes', f.type === 'checkbox' ? 'must be ticked' : f.type === 'signature' ? 'must be signed' : 'must be filled in'], ['no', 'can be left empty']], (v) => onChange({ required: v === 'yes' }))}.</>}
        {canBind && <>{' '}It {pick('Fills itself in with', f.bind ?? '', [['', 'is typed in'], ...binds.map(([v, l]): [string, string] => [v, `fills itself in: ${l.toLowerCase()}`])], (v) => onChange({ bind: (v || undefined) as FormField['bind'] }))}.</>}
      </p>}
      {f.type === 'select' && <label className="field"><span>Choices <span className="hint">separated by commas</span></span><input value={(f.options ?? []).join(', ')} onChange={(e) => onChange({ options: e.target.value.split(',').map((x) => x.trim()).filter(Boolean).slice(0, 20) })} /></label>}
      {f.type === 'date' && !f.copyOf && <div className="row" style={{ gap: 8 }}><DatePartPick f={f} onChange={onChange} /></div>}
      {office && <div className="tiny muted">Left empty on the tablet; whoever approves the form fills it in, in the approval queue.</div>}
      {!f.copyOf && !f.partOf && <FieldRules f={f} onChange={onChange} title="More checks" />}
      <div className="row" style={{ gap: 12 }}>
        <button type="button" className="btn link small" onClick={onShowInList}>Show in the list</button>
        <button type="button" className="btn link small" style={{ color: 'var(--bad)' }} onClick={onRemove}>Remove box</button>
      </div>
    </div>
  );
}

/** What a row of the field list can do; the same functions for every row and every render (see Editor). */
interface RowActions { select: (k: string) => void; change: (k: string, p: Partial<FormField>) => void; move: (k: string, d: -1 | 1) => void; place: (k: string) => void; remove: (k: string) => void }
/** Every field of the form, for the rules that name another field. Read only by a row whose rules are open. */
const AllFields = createContext<FormField[]>([]);

const FieldRow = memo(function FieldRow({ f, i, last, selected, fromPdf, steps, fns, drawing, copyLabel }: {
  f: FormField; i: number; last: boolean; selected: boolean; fromPdf: boolean; steps: string[]; fns: RowActions; drawing?: boolean; copyLabel?: string;
}) {
  const onSelect = () => fns.select(f.key);
  const onChange = (p: Partial<FormField>) => fns.change(f.key, p);
  const onMove = (d: -1 | 1) => fns.move(f.key, d);
  const onRemove = () => fns.remove(f.key);
  const onPlace = fromPdf ? () => fns.place(f.key) : undefined;
  const office = isOffice(f);
  return (
    <div id={`field-${f.key}`} className={`field-row ${selected ? 'on' : ''}`} onFocus={onSelect} onClick={onSelect} role="group" aria-label={`Field ${i + 1}: ${f.label}`}>
      <div className="row" style={{ gap: 8, alignItems: 'flex-end' }}>
        <label className="field grow" style={{ flex: '2 1 200px' }}><span>Label</span><input value={f.label} onChange={(e) => onChange({ label: e.target.value })} /></label>
        <label className="field" style={{ flex: '1 1 130px' }}><span>Kind</span>
          <select value={f.type} disabled={!!f.pdfName && f.type === 'signature'} onChange={(e) => onChange(kindPatch(f, e.target.value as FormField['type']))}>{TYPES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></label>
        <label className="check small" style={{ paddingBottom: 12 }}><input type="checkbox" checked={!!f.required} onChange={(e) => onChange({ required: e.target.checked })} /> Required</label>
      </div>
      <div className="row" style={{ gap: 8, alignItems: 'flex-end' }}>
        {f.type === 'select' && <label className="field grow"><span>Choices <span className="hint">separated by commas</span></span><input value={(f.options ?? []).join(', ')} onChange={(e) => onChange({ options: e.target.value.split(',').map((x) => x.trim()).filter(Boolean).slice(0, 20) })} /></label>}
        {f.type === 'signature' ? (
          <label className="field"><span>Signed by</span><select value={f.signer ?? 'examiner'} onChange={(e) => onChange({ signer: e.target.value as 'examiner' | 'candidate' })}><option value="examiner">{steps.length > 1 ? "The step's signer" : 'The examiner'}</option><option value="candidate">The pilot, in person</option></select></label>
        ) : ['text', 'date'].includes(f.type) && !f.partOf && (
          <label className="field"><span>Fills itself in with</span><select value={f.bind ?? ''} onChange={(e) => onChange({ bind: (e.target.value || undefined) as FormField['bind'] })}>
            <option value="">Nothing (typed in)</option>{(office ? OFFICE_BINDS : BINDS).filter(([v]) => (f.type === 'date') === (v === 'today')).map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></label>
        )}
        {/* Who fills it in: a sign-off step, or the office when it approves the form (not a signature box). */}
        {f.type === 'date' && <DatePartPick f={f} onChange={onChange} />}
        {(steps.length > 1 || f.type !== 'signature') && !f.partOf && <label className="field"><span>Filled in by</span><select value={f.step ?? 0} data-testid="filled-in-by" onChange={(e) => onChange(stepPatch(f, Number(e.target.value) || undefined))}>
          {steps.map((n, k) => <option key={k} value={k}>{steps.length > 1 ? `${k + 1}. ${n}` : n}</option>)}
          {f.type !== 'signature' && <option value={OFFICE_STEP}>The office, at approval</option>}</select></label>}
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
      {office && <div className="tiny muted" data-testid="office-note">Office use: left empty on the tablet. Whoever approves the form fills it in, in the approval queue{f.bind === 'today' ? ', with the date filled in for them' : f.bind === 'approver.initials' ? ', with their initials filled in for them' : f.bind === 'approver.name' ? ', with their name filled in for them' : ''}, and it is printed on the filed form. A form with office boxes always waits in the approval queue.</div>}
      {!f.copyOf && !f.partOf && <FieldRules f={f} onChange={onChange} />}
      {f.copyOf && <div className="tiny muted">The PDF shows “{copyLabel}” again here: it shows the same answer and is not typed in.</div>}
    </div>
  );
});

const PART_WORDS = { day: 'Day', month: 'Month', year: 'Year' } as const;
/** A date the form prints as three blanks ("__ - __ - __ (dd/mm/yr)"): a box over each, the Day, the Month and the
 *  Year. The Day box is the date itself (its label, rules and what fills it in); a Month or Year box goes with the
 *  nearest Day box, and can be moved to another. Reads every field only for date boxes, which are few. */
function DatePartPick({ f, onChange }: { f: FormField; onChange: (p: Partial<FormField>) => void }) {
  const all = useContext(AllFields);
  const days = all.filter((x) => x.key !== f.key && x.type === 'date' && x.datePart === 'day' && !x.partOf);
  const nearest = () => {
    const p = f.place;
    if (!p) return days[0];
    const d = (x: FormField) => (!x.place ? 1e6 : x.place.page !== p.page ? 1e5 : Math.abs(x.place.y - p.y) * 4 + Math.abs(x.place.x - p.x) + (x.place.x > p.x ? 500 : 0));
    return [...days].sort((a, b) => d(a) - d(b))[0];
  };
  const owner = f.partOf ? all.find((x) => x.key === f.partOf) : undefined;
  return <>
    <label className="field"><span>Part of the date</span><select aria-label="Part of the date" value={f.datePart ?? ''} onChange={(e) => {
      const part = (e.target.value || undefined) as FormField['datePart'];
      if (!part) return onChange({ datePart: undefined, partOf: undefined });
      if (part === 'day') return onChange({ datePart: 'day', partOf: undefined, dateStyle: f.dateStyle ?? 'dd/mm/yy' });
      const day = owner && part !== f.datePart ? owner : nearest();
      // It shows its part of the Day box's date: nothing of its own to type, check or fill in.
      onChange({ datePart: part, partOf: day?.key, step: day?.step, required: false, bind: undefined, requiredIf: undefined, notFuture: undefined, after: undefined });
    }}><option value="">The whole date</option>{(['day', 'month', 'year'] as const).map((p) => <option key={p} value={p}>{PART_WORDS[p]}</option>)}</select></label>
    {f.partOf != null && days.length > 1 && <label className="field"><span>Of the date</span><select aria-label="Of the date" value={f.partOf} onChange={(e) => {
      const day = days.find((x) => x.key === e.target.value); if (day) onChange({ partOf: day.key, step: day.step });
    }}>{days.map((x) => <option key={x.key} value={x.key}>{x.label}</option>)}</select></label>}
    {f.datePart && f.datePart !== 'day' && <div className="tiny muted" style={{ flexBasis: '100%' }} data-testid="date-part-note">
      {owner ? `Shows the ${f.datePart} of “${owner.label}”. The examiner types it in this box; it is checked and filed with that date.`
        : 'Mark the box over the day as Day first, then pick this part again: it then goes with that date.'}</div>}
    {f.datePart === 'day' && <div className="tiny muted" style={{ flexBasis: '100%' }}>This box is the date and takes its day. Mark the boxes over its month and year as Month and Year.</div>}
  </>;
}

/** What Validate checks on a box, beyond "required" (server/src/lib/formRules.ts runs the same rules). */
// The rules are drawn only while they are open: each lists every other field of the form, which for a long form is
// hundreds of choices in every row.
function FieldRules({ f, onChange, title = 'Rules for Validate' }: { f: FormField; onChange: (p: Partial<FormField>) => void; title?: string }) {
  const [open, setOpen] = useState(false);
  const n = f.type === 'signature' ? (f.requiredIf ? 1 : 0) : [f.format || f.pattern, f.notFuture, f.after, f.requiredIf, f.group, f.dateStyle].filter(Boolean).length;
  return (
    <details className="small" open={open} onToggle={(e) => setOpen((e.currentTarget as HTMLDetailsElement).open)} onClick={(e) => e.stopPropagation()}>
      <summary>{title}{n ? ` (${n} set)` : ''}</summary>
      {open && <RulesBody f={f} onChange={onChange} />}
    </details>
  );
}
function RulesBody({ f, onChange }: { f: FormField; onChange: (p: Partial<FormField>) => void }) {
  const all = useContext(AllFields);
  const others = all.filter((x) => x.key !== f.key && x.type !== 'signature');
  const dates = others.filter((x) => x.type === 'date');
  const groups = [...new Set(all.map((x) => x.group?.name).filter(Boolean))] as string[];
  const custom = !f.format && f.pattern != null;
  // A signature box has one rule: it must be signed only when another box is filled in or ticked.
  if (f.type === 'signature') return (
      <div className="row" style={{ gap: 8, alignItems: 'flex-end', marginTop: 8 }}>
        <label className="field"><span>Must be signed</span><select aria-label="Must be signed" value={f.requiredIf?.key ?? ''} onChange={(e) => onChange(e.target.value ? { required: false, requiredIf: { key: e.target.value, is: f.requiredIf?.is } } : { requiredIf: undefined })}>
          <option value="">{f.required ? 'Always (required)' : 'Only if the signer chooses to'}</option>{others.map((x) => <option key={x.key} value={x.key}>When “{x.label}” is {x.type === 'checkbox' ? 'ticked' : 'filled in'}</option>)}</select></label>
        {f.requiredIf && all.find((x) => x.key === f.requiredIf!.key)?.type !== 'checkbox' && <label className="field"><span>…is <span className="hint">blank = filled in</span></span><input aria-label="Needed when it is" value={f.requiredIf.is ?? ''} onChange={(e) => onChange({ requiredIf: { key: f.requiredIf!.key, is: e.target.value || undefined } })} /></label>}
      </div>
  );
  return (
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
  );
}

/** The blank form drawn with pdf.js, with a box over each field's place. */
type Place = NonNullable<FormField['place']>;
/** A field suggested from the boxes found on the form, with why it was suggested. */
type Found = FormField & { place: Place; why: string };
/** Where a box sits on the drawn page, in screen pixels (PDF points have their origin at the bottom left). */
const boxAt = (p: Place, scale: number, pageH: number) => ({ left: p.x * scale, top: (pageH - p.y - p.h) * scale, width: Math.max(8, p.w * scale), height: Math.max(8, p.h * scale) });
interface BoxActions {
  click: (f: FormField) => void; key: (e: React.KeyboardEvent, f: FormField) => void; start: (e: React.PointerEvent, f: FormField, mode: 'move' | 'size') => void;
  move: (e: React.PointerEvent) => void; end: () => void;
}
/** One field's box on the form in the editor: dragged to move, resized from its corner. */
const PreviewBox = memo(function PreviewBox({ f, on, also, scale, pageH, act, moving }: { f: FormField; on: boolean; also?: boolean; scale: number; pageH: number; act: BoxActions; moving: boolean }) {
  const canMove = moving && movable(f);
  return (
    <button type="button" className={`form-box ${f.type} ${on ? 'on' : ''} ${also && !on ? 'also' : ''} ${canMove ? 'movable' : ''}`}
      title={canMove ? `${f.label}: drag to move, drag the corner to resize` : f.label}
      aria-label={`Place of ${f.label}`} style={boxAt(f.place!, scale, pageH)}
      onClick={() => act.click(f)} onKeyDown={(e) => act.key(e, f)}
      onPointerDown={(e) => act.start(e, f, 'move')} onPointerMove={act.move} onPointerUp={act.end} onPointerCancel={act.end}>
      {on && <span className="form-box-label">{f.label}</span>}
      {canMove && <span className="form-box-handle" aria-hidden="true" onPointerDown={(e) => act.start(e, f, 'size')} onPointerMove={act.move} onPointerUp={act.end} onPointerCancel={act.end} />}
    </button>
  );
});

/** Every box can be moved and resized, the PDF's own fillable fields too: the answer is printed where the box is
 *  now (formPdf.fillFormPdf moves the field), so staff can fix a form's layout without a new PDF. */
const movable = (_f: FormField) => true;

/** The blank form drawn with pdf.js, with a box over each field's place. Boxes the app prints into can be dragged,
 *  resized from their corner (or moved with the arrow keys; Shift for bigger steps, Alt to resize), and new ones drawn. */
function FormPreview({ moving = false, picked, also, id, stamp, pages, fields, sel, onSelect, drawFor, onDrawn, onCancelDraw, onPlace, found, onToggleFound, goto, onPageShown }: {
  goto?: { page: number; n: number } | null; onPageShown?: (page: number) => void; moving?: boolean; picked?: React.ReactNode; also?: string[];
  id: number; stamp: string; pages: { w: number; h: number }[]; fields: FormField[]; sel: string | null; onSelect: (k: string, scroll?: boolean) => void;
  drawFor: string | null; onDrawn: (p: Place) => void; onCancelDraw: () => void; onPlace: (key: string, p: Place) => void;
  found: { key: string; label: string; type: FormField['type']; place: Place; keep: boolean }[]; onToggleFound: (key: string) => void;
}) {
  const [temp, setTemp] = useState<Place | null>(null);
  const alsoSet = useMemo(() => (also ? new Set(also) : null), [also]);
  const drag = useRef<{ key: string; mode: 'move' | 'size'; sx: number; sy: number; orig: Place } | null>(null);
  const dragged = useRef(false);   // a drag just ended: its click does not also jump the list to the field
  // The boxes get the same handlers every render, so dragging one box redraws that box alone, not every box on the page.
  const boxAct = useRef<BoxActions>(null!);
  const boxFns = useMemo<BoxActions>(() => ({
    click: (f) => boxAct.current.click(f), key: (e, f) => boxAct.current.key(e, f), start: (e, f, m) => boxAct.current.start(e, f, m),
    move: (e) => boxAct.current.move(e), end: () => boxAct.current.end(),
  }), []);
  const drawStart = useRef<{ x: number; y: number } | null>(null);
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [page, setPageRaw] = useState(0);
  const setPage = (n: number) => { setPageRaw(n); onPageShown?.(n); };
  const canvas = useRef<HTMLCanvasElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  // Zoom: 1 fills the width of the panel; "Whole page" is the zoom at which the page's height fits as well.
  const [zoom, setZoomRaw] = useState<number | null>(null);
  const viewH = () => Math.max(320, Math.round(window.innerHeight * 0.78));
  useEffect(() => {
    let live = true; let d: PDFDocumentProxy | null = null;
    openPdf(`/api/forms/templates/${id}/pdf?at=${encodeURIComponent(stamp)}`).then((x) => { d = x; if (live) setDoc(x); else void x.loadingTask.destroy(); }, (e) => live && setError(e.message));
    return () => { live = false; if (d) void d.loadingTask.destroy(); };
  }, [id, stamp]);
  useEffect(() => {
    const el = scroller.current; if (!el) return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth - 2)); ro.observe(el);
    return () => ro.disconnect();
  }, []);
  useEffect(() => { if (goto && goto.page >= 0 && goto.page < pages.length) { setPage(goto.page); scroller.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); } }, [goto]); // eslint-disable-line react-hooks/exhaustive-deps
  // Follow the selected field to its page.
  useEffect(() => { const f = fields.find((x) => x.key === sel); if (f?.place && f.place.page !== page) setPage(f.place.page); }, [sel]); // eslint-disable-line react-hooks/exhaustive-deps
  const size = pages[page] ?? pages[0];
  const base = width && size ? width / size.w : 0;
  const wholePage = base && size ? Math.min(1, viewH() / (size.h * base)) : 1;
  // Opens on the whole page where there is room to work on it at that size; on a narrow screen, on its width.
  const z = zoom ?? (width >= 560 ? wholePage : 1);
  const scale = base * z;
  /** Zooms about a point of the view (the pointer, or the middle), so what is under it stays under it. */
  const setZoom = (next: number, at?: { x: number; y: number }) => {
    const el = scroller.current; const n = Math.min(4, Math.max(0.25, Math.round(next * 100) / 100));
    if (el && z > 0) {
      const r = el.getBoundingClientRect(); const sp = screenPx(el); const px = at ? (at.x - r.left) / sp : el.clientWidth / 2, py = at ? (at.y - r.top) / sp : el.clientHeight / 2;
      // The point of the page under (px, py), measured from the page's own corner (it is centred when narrower).
      const c = box.current!; const ox = c.offsetLeft, oy = c.offsetTop;
      const k = n / z; pendingScroll.current = { x: (el.scrollLeft + px - ox) * k, y: (el.scrollTop + py - oy) * k, px, py };
    }
    setZoomRaw(n);
  };
  // Scrolled once the page has its new size: React may draw the new zoom after the next frame, and a scroll set
  // before then is cut short by the old size.
  const pendingScroll = useRef<{ x: number; y: number; px: number; py: number } | null>(null);
  useLayoutEffect(() => {
    const el = scroller.current, c = box.current, s = pendingScroll.current;
    if (!el || !c || !s) return;
    pendingScroll.current = null;
    el.scrollLeft = s.x + c.offsetLeft - s.px; el.scrollTop = s.y + c.offsetTop - s.py;
  }, [z]);
  const zRef = useRef(z); zRef.current = z;
  const zoomTo = useRef(setZoom); zoomTo.current = setZoom;
  useEffect(() => {
    const el = scroller.current; if (!el) return;
    // Ctrl + wheel, which is also what a pinch on a trackpad sends.
    const wheel = (e: WheelEvent) => { if (!e.ctrlKey && !e.metaKey) return; e.preventDefault(); zoomTo.current(zRef.current * Math.exp(-e.deltaY / 300), { x: e.clientX, y: e.clientY }); };
    // A two-finger pinch on an iPad (Safari's own gesture events).
    let start = 1;
    const gs = (e: any) => { e.preventDefault(); start = zRef.current; };
    const gc = (e: any) => { e.preventDefault(); zoomTo.current(start * e.scale, { x: e.clientX, y: e.clientY }); };
    el.addEventListener('wheel', wheel, { passive: false }); el.addEventListener('gesturestart', gs); el.addEventListener('gesturechange', gc);
    return () => { el.removeEventListener('wheel', wheel); el.removeEventListener('gesturestart', gs); el.removeEventListener('gesturechange', gc); };
  }, []);
  // Dragging the empty part of the page with the mouse moves it around (touch scrolls by itself).
  const pan = useRef<{ x: number; y: number; l: number; t: number } | null>(null);
  const panDown = (e: React.PointerEvent) => { if (e.pointerType !== 'mouse' || e.button !== 0 || drawFor || (e.target as HTMLElement).closest('.form-box, .box-say')) return; const el = scroller.current!; pan.current = { x: e.clientX, y: e.clientY, l: el.scrollLeft, t: el.scrollTop }; el.setPointerCapture(e.pointerId); };
  const panMove = (e: React.PointerEvent) => { const p0 = pan.current; if (!p0) return; const el = scroller.current!; const sp = screenPx(el); el.scrollLeft = p0.l - (e.clientX - p0.x) / sp; el.scrollTop = p0.t - (e.clientY - p0.y) / sp; };
  const panUp = () => { pan.current = null; };
  useEffect(() => {
    if (!doc || !scale) return;
    let task: { cancel: () => void; promise: Promise<void> } | null = null; let live = true;
    (async () => {
      const p = await doc.getPage(page + 1);
      if (!live) return;
      // As sharp as the screen, whatever the zoom, without a canvas larger than a tablet can hold.
      const dpr = Math.min(window.devicePixelRatio || 1, 3, 4096 / Math.max(1, size.w * scale), 4096 / Math.max(1, size.h * scale));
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
  const pt = (e: React.PointerEvent) => { const b = box.current!.getBoundingClientRect(); const k = screenPx(box.current!) * scale; return { x: (e.clientX - b.left) / k, y: size.h - (e.clientY - b.top) / k }; };
  const startDrag = (e: React.PointerEvent, f: FormField, mode: 'move' | 'size') => {
    if (!moving || !movable(f) || drawFor) return;
    // With a finger, only the selected box moves: a swipe that starts on any other box scrolls the form (on a page
    // covered in boxes there is little else to start a swipe on), and a tap selects it.
    if (e.pointerType !== 'mouse' && sel !== f.key) return;
    e.preventDefault(); e.stopPropagation();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    // Taking the press for the drag also keeps the browser from moving the focus; move it to the box, so the arrow
    // keys and Ctrl+C / Ctrl+V act on it, not on the box last typed in.
    (e.currentTarget as HTMLElement).closest('button')?.focus({ preventScroll: true });
    // Pointer movement in screen pixels, so a page that scrolls under the pointer does not move the box.
    drag.current = { key: f.key, mode, sx: e.clientX, sy: e.clientY, orig: f.place! };
    dragged.current = false;
    onSelect(f.key, false);   // selected, without scrolling the page under the pointer
  };
  const moveDrag = (e: React.PointerEvent) => {
    const d = drag.current; if (!d) return;
    const k = screenPx(box.current!) * scale; const dx = (e.clientX - d.sx) / k, dy = -(e.clientY - d.sy) / k; const o = d.orig;
    if (Math.abs(dx) + Math.abs(dy) > 1) dragged.current = true;
    onPlace(d.key, fit(d.mode === 'move' ? { ...o, x: o.x + dx, y: o.y + dy } : { ...o, w: o.w + dx, h: o.h - dy, y: o.y + dy }));
  };
  const endDrag = () => { drag.current = null; };
  const keyMove = (e: React.KeyboardEvent, f: FormField) => {
    const dirs: Record<string, [number, number]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, 1], ArrowDown: [0, -1] };
    const d = dirs[e.key]; if (!d || !moving || !movable(f)) return;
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
  const at = (p: Place) => boxAt(p, scale, size.h);
  boxAct.current = { click: (f) => { if (!dragged.current) onSelect(f.key); dragged.current = false; }, key: keyMove, start: startDrag, move: moveDrag, end: endDrag };
  return (
    <div className="col" style={{ gap: 8 }}>
      <div className="row" style={{ gap: 6 }} role="toolbar" aria-label="Page and zoom">
        {pages.length > 1 && <>
          <button className="btn small" aria-label="Previous page" disabled={page === 0} onClick={() => setPage(page - 1)}>‹</button>
          <span className="small">Page {page + 1} of {pages.length}</span>
          <button className="btn small" aria-label="Next page" disabled={page >= pages.length - 1} onClick={() => setPage(page + 1)}>›</button>
        </>}
        <span className="grow" />
        <button className="btn small" aria-label="Zoom out" disabled={z <= 0.25} onClick={() => setZoom(z / 1.25)}>−</button>
        <span className="small" aria-label="Zoom" style={{ minWidth: 44, textAlign: 'center' }}>{Math.round(scale * 100)}%</span>
        <button className="btn small" aria-label="Zoom in" disabled={z >= 4} onClick={() => setZoom(z * 1.25)}>+</button>
        <button className="btn small" aria-pressed={Math.abs(z - wholePage) < 0.01} onClick={() => setZoom(wholePage)}>Whole page</button>
        <button className="btn small" aria-pressed={Math.abs(z - 1) < 0.01} onClick={() => setZoom(1)}>Fit width</button>
      </div>
      {error && <div className="flash err">{error}</div>}
      <div ref={scroller} className="form-preview-scroll" style={{ maxHeight: viewH() + 2 }} onPointerDown={panDown} onPointerMove={panMove} onPointerUp={panUp} onPointerCancel={panUp}>
      <div ref={box} className="form-preview" style={{ width: size && scale ? size.w * scale : '100%', height: size && scale ? size.h * scale : 400 }}>
        <canvas ref={canvas} aria-label={`Blank form, page ${page + 1}`} role="img" />
        {scale > 0 && onPage.map((f) => <PreviewBox key={f.key} f={f} on={sel === f.key} scale={scale} pageH={size.h} act={boxFns} moving={moving} also={alsoSet?.has(f.key)} />)}
        {scale > 0 && picked && (() => {
          const f = fields.find((x) => x.key === sel);
          if (!f?.place || f.place.page !== page) return null;
          const b = at(f.place), W = size.w * scale, H = size.h * scale, w = Math.min(380, W - 16);
          // Beside the page when there is room (it then covers no box); otherwise under or over the box.
          const room = (width - W) / 2 - 20, side = room >= 240;
          const below = b.top + b.height + 10 < H * 0.55;
          const style: React.CSSProperties = side ? { left: W + 12, width: Math.min(380, room), top: Math.max(0, Math.min(b.top - 24, H - 420)) }
            : { left: Math.max(8, Math.min(b.left, W - w - 8)), width: w, ...(below ? { top: b.top + b.height + 10 } : { bottom: H - b.top + 10 }) };
          return <div className={`box-say${side ? ' beside' : ''}`} role="dialog" aria-label="The picked box" onPointerDown={(e) => e.stopPropagation()} style={style}>{picked}</div>;
        })()}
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
    </div>
  );
}

/** "Admin, Chief Pilot or Training Captain": who a step or the view list names, in words. */
function whoSays(who: Who, roles: [string, string][], tags: TagInfo[], people: Person[], or: 'or' | 'and'): string {
  const names = [
    ...roles.filter(([r]) => who.roles.includes(r)).map(([, l]) => l),
    ...who.tags.map((id) => `people tagged ${tags.find((x) => x.id === id)?.name ?? id}`),
    ...who.users.map((id) => people.find((x) => x.id === id)?.name ?? `person ${id}`),
  ];
  return names.length <= 1 ? names[0] ?? 'nobody yet' : `${names.slice(0, -1).join(', ')} ${or} ${names[names.length - 1]}`;
}
/** The sign-off steps and who sees the form, as one line: shown while the steps are folded away. */
export function workflowSays(wf: Workflow, tags: TagInfo[], people: Person[]): string {
  const steps = wf.steps.map((st) => `${st.name} (${st.who.candidate ? 'the pilot, in their app' : st.who.outside ? 'an outside person' : whoSays(st.who, SIGN_ROLES, tags, people, 'or')})`);
  const seen = whoSays({ ...wf.view, roles: ['admin', ...wf.view.roles.filter((r) => r !== 'admin')] }, [['admin', 'Admin'], ...VIEW_ROLES], tags, people, 'and');
  return `Signed by ${steps.join(', then ')}. Seen by ${seen}.`;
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
  const rules = (f: FormField) => JSON.stringify([f.type, !!f.required, f.format, f.pattern, f.patternHint, f.notFuture, f.after, f.requiredIf, f.group, f.dateStyle, f.bind, f.signer, f.step ?? 0, f.options, f.datePart, f.partOf]);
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
  const find = (d: Record<string, unknown>, sg: typeof sigs) => checkAnswers(withImplicitRules(step0), { ...d, ...signedBoxes(fields, 0, d, sg) });
  const validate = () => { const p = find(data, sigs); setProblems(p); const k = p.find((x) => x.key)?.key; if (k) setFocus({ key: k, n: Date.now() }); };
  return (
    <div className="modal-back" role="presentation">
      <div className="modal wide" role="dialog" aria-label="Try out the form">
        <div className="row between"><h2>Try it out</h2><button className="btn small" onClick={onClose}>Close</button></div>
        <div className="small muted">Fill it in as an examiner would, then press Validate. Nothing is saved or sent. Fields that fill themselves in from the binder are left empty here.</div>
        <FormPage url={`/api/forms/templates/${id}/pdf?at=${encodeURIComponent(stamp)}`} fields={fields} step={0} data={data}
          onPatch={(patch) => { const d = { ...data, ...patch }; setData(d); if (problems) setProblems(find(d, sigs)); }}
          errors={new Map((problems ?? []).filter((p) => p.key).map((p) => [p.key, p.message]))} sigs={sigs}
          onSigned={(w, png, boxes) => { const sg = { ...sigs, [w]: png }; const d = { ...data, ...boxes }; setSigs(sg); setData(d); if (problems) setProblems(find(d, sg)); }}
          grades={['1 – Unsatisfactory', '2 – Below standard', '3 – Standard', '4 – Above standard']} focus={focus} names={{ examiner: 'The examiner', candidate: 'The pilot' }}
          toolbar={<button type="button" className="btn primary" onClick={validate}>Validate</button>} />
        {problems && (problems.length ? <div className="fp-problems" role="alert" aria-label="What to fix"><b style={{ color: 'var(--bad)' }}>{problems.length === 1 ? '1 thing' : `${problems.length} things`} an examiner would be asked to fix</b>
          <ol>{problems.map((p, i) => <li key={i}><button type="button" className="btn link small" onClick={() => setFocus({ key: p.key, n: Date.now() })}>{p.message}</button></li>)}</ol></div>
          : <div className="flash ok" role="status">Everything checks out. An examiner's form would be signed and sent for approval now.</div>)}
      </div>
    </div>
  );
}
