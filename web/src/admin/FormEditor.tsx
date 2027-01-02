// The check form editor (admins): name and fix a form's boxes beside a preview of it, choose who signs, and publish it
// as a locked version. Its parts: FormPreview (the page), FormBox (the boxes in words), FormSteps (who signs),
// FormPublish (try out, publish), formColumns (a page's columns) and formEdit (what they share).
import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api';
import { DocLink } from '../DocViewer';
import { navigate } from '../router';
import { Flash, Help, Loading, Modal, fmtTime, useAction, useLoad } from '../ui';
import type { FormField, TagInfo, TrainingItem, Workflow } from '../types';
import { isOffice } from '../../../server/src/lib/formRules';
import { SOFT_DPI, checkPages, dismissalOf, type PageCheck, type Review } from '../../../server/src/lib/formCoverage';
import { useUnsaved } from './adminKit';
import { StatusOf } from './formParts';
import { AllFields, BoxSay, FieldRow, PartsList, type RowActions } from './FormBox';
import { columnFor, onRowOf, partName } from './formColumns';
import { BINDS, OFFICE_BINDS, TYPES, plural, type Found, type Person, type Place, type Tpl } from './formEdit';
import { FormPreview } from './FormPreview';
import { PublishBox, TryOut, changesOf } from './FormPublish';
import { StepsEditor, defaultWorkflow } from './FormSteps';

/** "pages 1 to 3 and 6" */
const pageList = (ix: number[]) => { const n = ix.map((i) => i + 1); const runs: string[] = []; for (let i = 0; i < n.length; i++) { let j = i; while (n[j + 1] === n[j] + 1) j++; runs.push(j > i + 1 ? `${n[i]} to ${n[j]}` : j > i ? `${n[i]}, ${n[j]}` : `${n[i]}`); i = j; } return `page${n.length > 1 ? 's' : ''} ${runs.length > 1 ? `${runs.slice(0, -1).join(', ')} and ${runs[runs.length - 1]}` : runs[0]}`; };

export function FormEditor({ id }: { id: number }) {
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
    return `${n ? `${plural(n, 'box', 'boxes')} read from ${plural(Math.max(1, pages), 'page')}.${check ? ` ${plural(check, 'page needs', 'pages need')} a decision from you.` : ''}` : 'This PDF has no fillable fields, so PTR is looking for its answer boxes.'}${q.get('scripts') ? ' Scripts in the PDF were taken out.' : ''}`;
  });
  // Answer boxes found on the form (phase 9): suggestions the admin ticks or unticks, then adds as fields.
  const [found, setFound] = useState<{ fields: Found[]; keep: Set<string>; scanned: number; pages: number } | null>(null);
  const [finding, setFinding] = useState(false);
  const autoFind = useRef(new URLSearchParams(location.search).get('new') === '0');
  const { busy, err, run } = useAction();
  const [trying, setTrying] = useState(false);
  const [tab, setTab] = useState<'layout' | 'details' | 'versions'>('layout');
  const wide = useWide();
  const [publishing, setPublishing] = useState(false);
  const [asking, setAsking] = useState<'leave' | 'delete' | null>(null);
  const more = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const away = (e: Event) => { if (more.current?.open && !more.current.contains(e.target as Node)) more.current.open = false; };
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape' && more.current) more.current.open = false; };
    document.addEventListener('pointerdown', away); document.addEventListener('keydown', esc);
    return () => { document.removeEventListener('pointerdown', away); document.removeEventListener('keydown', esc); };
  }, []);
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
    setFlash(`${plural(add.length, 'box', 'boxes')} added. Check each name and kind.`);
  }
  // The page-by-page check, run on the changes as they are made (the server runs the same check before publishing).
  const checks = useMemo<PageCheck[]>(() => (t.data?.pdf && draft ? checkPages(t.data.pdf.pages.length, t.data.seen ?? null, draft.fields, draft.review) : []), [t.data, draft]);
  const toggleFound = (k: string) => { if (!found) return; const keep = new Set(found.keep); if (keep.has(k)) keep.delete(k); else keep.add(k); setFound({ ...found, keep }); };
  // A form can have hundreds of fields. Typing in one or dragging its box must not redraw every other row, so each
  // row gets the same handlers every time (they look up the latest state when called) and is drawn again only when
  // its own field changes.
  const dirty = useMemo(() => !!t.data && !!draft && JSON.stringify(asDraft(t.data)) !== JSON.stringify(draft), [t.data, draft]); // eslint-disable-line react-hooks/exhaustive-deps
  useUnsaved(dirty);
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
    setFlash(`Pasted “${f.label}”. Drag it into place.`);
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
    setFlash(made.length ? `${made.length} box${made.length === 1 ? '' : 'es'} made from “${selField.label}”, ${repeat.dir === 'across' ? 'side by side' : 'one under another'}.${made.length < repeat.n ? ' The rest would have been off the page.' : ''} Check the names.` : 'There is no room on the page for another box that way.');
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
    if (r) { setFlash('Saved.'); t.reload(); }
  }
  async function publish(note?: string) {
    const r = await run(() => api.post<{ version: number }>(`/forms/templates/${id}/publish`, note ? { note } : {}));
    if (r) { setPublishing(false); setFlash(`Published as version ${r.version}.`); t.reload(); }
  }
  async function act(what: 'retire' | 'restore') {
    if (await run(() => api.post(`/forms/templates/${id}/${what}`))) { setFlash(what === 'retire' ? 'Retired. Forms already filled in are kept.' : 'Back in use.'); t.reload(); }
  }
  async function remove() {
    if (await run(() => api.del(`/forms/templates/${id}`))) navigate('/forms');
  }
  async function replacePdf(f: File) {
    const fd = new FormData(); fd.append('file', f);
    // Changes not saved yet are saved first: the new edition takes over the names and settings from there.
    const r = await run(async () => { if (dirty) await api.put<Tpl>(`/forms/templates/${id}`, draft); return api.upload<Tpl>(`/forms/templates/${id}/pdf`, fd, 'PUT'); });
    if (r) { setFlash(`New edition read: ${plural(r.fields.length, 'box', 'boxes')} on ${plural(r.pdf?.pages.length ?? 1, 'page')}. Your names and settings were kept where the box is still there.`); t.reload(); }
  }
  const itemsList = items.data?.filter((i) => i.active) ?? [];
  const pageChecks = <ol className="page-checks">{checks.map((c) => (
    <li key={c.page} className={c.state === 'ok' ? 'done' : 'todo'} data-state={c.state} aria-label={`Page ${c.page + 1}`}>
      <button type="button" className="btn link pc-page" title="Show this page" onClick={() => { setGoto({ page: c.page, n: Date.now() }); setListPage(c.page); }}>Page {c.page + 1}</button>
      <span className={c.state === 'ok' ? 'small ok-text' : 'badge b-due30'}>{c.state === 'ok' ? 'Ready' : c.state === 'open' ? `${c.open.length} not set up` : c.state === 'empty' ? 'No boxes' : 'Not read'}</span>
      {c.state === 'unread' && <span className="small say">{c.say}</span>}
      <span className="pc-act">
        {c.state === 'open' && <>
          <button className="btn small primary" onClick={() => reviewOpen(c)}>Review the {c.open.length} box{c.open.length === 1 ? '' : 'es'}</button>
          <button className="btn small" onClick={() => { setFound(null); setReview(c.page, (r) => ({ ...r, dismissed: [...(r.dismissed ?? []), ...c.open.map((b) => dismissalOf(b.place))] })); }}>Not for answers</button>
        </>}
        {c.state === 'empty' && <button className="btn small" onClick={() => setReview(c.page, (r) => ({ ...r, ok: true }))}>Nothing to fill in</button>}
        {c.state === 'unread' && <button className="btn small" onClick={() => setReview(c.page, (r) => ({ ...r, ok: true }))}>I checked it</button>}
        {c.state === 'ok' && (c.confirmed || !!draft.review.pages?.[String(c.page)]?.dismissed?.length) && <button className="btn link small" onClick={() => setReview(c.page, () => ({}))}>Undo</button>}
      </span>
    </li>
  ))}</ol>;
  const pick = selField?.place && !drawFor && !(moving && (listOpen || !wide)) ? <BoxSay f={selField} steps={steps} onChange={(p) => (toColumn ? changeColumn(p) : setField(selField.key, p))}
    onRename={(label) => setField(selField.key, { label })} column={column.length >= 3 ? column.length : 0} columnName={column.length >= 3 ? partName(column).name : undefined} toColumn={toColumn} onScope={(all) => setAllFor(all ? selField.key : null)}
    onClose={() => setSel(null)} onRemove={() => { rowAct.current.remove(selField.key); setSel(null); }}
    onShowInList={() => { setListOpen(true); setListPage('all'); setTimeout(() => document.getElementById(`field-${selField.key}`)?.scrollIntoView({ block: 'center', behavior: 'smooth' }), 50); }} /> : null;
  const things = tpl.pdf ? 'Boxes' : 'Questions';
  const canPublish = !(busy || dirty || todo.length > 0 || (!!tpl.version && !tpl.changed));
  const tabs: [typeof tab, string][] = [['layout', tpl.pdf ? 'Layout' : 'Questions'], ['details', 'Details and signing'], ...(tpl.versions.length ? [['versions', `Versions (${tpl.versions.length})`] as [typeof tab, string]] : [])];
  return (
    <div className="cf fe col">
      <button className="btn link cf-back" onClick={() => (dirty ? setAsking('leave') : navigate('/forms'))}>‹ Check form templates</button>
      <header className="fe-head">
        <div className="fe-title"><h1>{draft.name.trim() || tpl.name}</h1><StatusOf t={tpl} />{tpl.version ? <span className="cf-ver">v{tpl.version}</span> : null}
          {dirty ? <span className="small fe-dirty" role="status">Not saved</span> : todo.length > 0 && <button type="button" className="btn link small" onClick={() => { setTab('layout'); setGoto({ page: todo[0].page, n: Date.now() }); }}>{plural(todo.length, 'page')} to settle before publishing</button>}</div>
        <div className="fe-act">
          {tpl.pdf && <button className="btn" disabled={!draft.fields.some((f) => f.place)} onClick={() => setTrying(true)}>Try it out</button>}
          <button className={`btn${dirty ? ' primary' : ''}`} disabled={busy || !dirty} onClick={save}>Save changes</button>
          {tpl.status !== 'retired' && <button className={`btn${dirty ? '' : ' primary'}`} disabled={!canPublish} title={dirty ? 'Save first' : todo.length ? `Settle ${pageList(todo.map((c) => c.page))} first` : undefined} onClick={() => (tpl.version ? setPublishing(true) : void publish())}>{tpl.version ? `Publish version ${tpl.version + 1}` : 'Publish'}</button>}
          <details className="more-menu" ref={more}>
            <summary className="btn" role="button" aria-label="More">⋯</summary>
            <div className="more-menu-list" role="menu" onClick={(e) => { if ((e.target as HTMLElement).closest('button')) more.current!.open = false; }}>
              {tpl.pdf && <label className="btn" role="menuitem" style={{ cursor: 'pointer' }}>Upload a new edition<input type="file" accept="application/pdf,.pdf" hidden disabled={busy} onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; more.current!.open = false; if (f) void replacePdf(f); }} /></label>}
              {tpl.status === 'retired' ? <button className="btn" role="menuitem" disabled={busy || dirty} title={dirty ? 'Save first' : undefined} onClick={() => act('restore')}>Bring back</button>
                : tpl.version ? <button className="btn danger" role="menuitem" disabled={busy || dirty} title={dirty ? 'Save first' : undefined} onClick={() => act('retire')}>Retire</button>
                : <button className="btn danger" role="menuitem" disabled={busy} onClick={() => setAsking('delete')}>Delete draft</button>}
            </div>
          </details>
        </div>
      </header>
      <div className="tabs" role="tablist" aria-label="Form">{tabs.map(([k, l]) => <button key={k} role="tab" aria-selected={tab === k} className={tab === k ? 'on' : ''} onClick={() => setTab(k)}>{l}</button>)}</div>
      <Flash msg={flash} onClose={() => setFlash(null)} />
      {err && !publishing && <div className="flash err" role="alert">{err}</div>}

      {tab === 'details' && <>
        <section className="card" aria-label="Details">
          <div className="cf-two">
            <label className="field"><span>Name</span><input value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} /></label>
            <label className="field"><span>Renews when passed</span>
              <select value={draft.itemId ?? ''} onChange={(e) => setDraft({ ...draft, itemId: Number(e.target.value) || null })}>
                <option value="">The examiner picks each time</option>
                {itemsList.map((i) => <option key={i.id} value={i.id}>{i.section_num} · {i.name}</option>)}
              </select></label>
          </div>
        </section>
        <section className="card col" aria-label="Sign-off steps">
          <h2>Who signs, in order</h2>
          {!draft.workflow ? (
            <div className="row between">
              <span className="small">Any examiner fills it in and signs. The pilot can sign on the same tablet.</span>
              <button className="btn small" onClick={() => setDraft({ ...draft, workflow: defaultWorkflow() })}>Choose who signs</button>
            </div>
          ) : (
            <StepsEditor wf={draft.workflow} links={!!tpl.signLinks} tags={tags.data ?? []} people={(people.data ?? []).filter((p) => p.role !== 'pilot' && p.status !== 'disabled')}
              onChange={(workflow, stepNow = (n) => n) => setDraft({ ...draft, workflow, fields: draft.fields.map((f) => { const now = isOffice(f) ? f.step : stepNow(f.step ?? 0) || undefined; return (now ?? 0) === (f.step ?? 0) ? f : { ...f, step: now }; }) })} />
          )}
        </section>
      </>}

      {tab === 'versions' && <section className="card">
        <table className="list cf-table" aria-label="Published versions"><thead><tr><th>Version</th><th>What changed</th><th>Published</th><th>Filled in</th><th /></tr></thead>
          <tbody>{tpl.versions.map((v) => (
            <tr key={v.version}><td><b>v{v.version}</b>{v.version === tpl.version && tpl.status !== 'retired' && <span className="badge b-current cf-ver">In use</span>}</td>
              <td>{v.note ?? <span className="muted">First version</span>}</td>
              <td className="small">{fmtTime(v.published_at)}{v.published_by && <div className="muted">{v.published_by}</div>}</td>
              <td className="small">{plural(v.used, 'time')}</td>
              <td className="end">{tpl.pdf && <DocLink className="btn small" href={`/api/forms/templates/${id}/pdf?version=${v.version}`}>Blank form</DocLink>}</td></tr>
          ))}</tbody>
        </table>
      </section>}

      {tab === 'layout' && <AllFields.Provider value={draft.fields}>
        {tpl.soft && <div className="flash warn" role="note">{pageList(tpl.soft.pages).replace(/^p/, 'P')} of this PDF {tpl.soft.pages.length === 1 ? 'is a picture' : 'are pictures'} at about {tpl.soft.dpi} dots per inch, so the form looks soft (sharp is {SOFT_DPI} or more). A PDF saved from the original document is crisp.</div>}
        <div className={`fe-grid${tpl.pdf ? '' : ' plain'}${listOpen ? ' list-open' : ''}`}>
          {tpl.pdf && <section className="card col form-edit-pdf" aria-label="The form">
            <FormPreview id={id} moving={moving} stamp={tpl.updatedAt ?? ''} pages={tpl.pdf.pages} fields={draft.fields} sel={sel} drawFor={drawFor} onDrawn={drawn} onCancelDraw={() => setDrawFor(null)}
              tools={moving ? null : <button className="btn small" onClick={() => setMoving(true)}>Move or add boxes</button>}
              bar={<>{moving && (
                <div className="move-bar" role="toolbar" aria-label="Moving boxes">
                  {drawFor ? <>
                    <span className="small grow" role="status"><b>Drag on the form</b> where {drawFor === 'new' ? 'the new box' : `“${draft.fields.find((f) => f.key === drawFor)?.label}”`} goes</span>
                    <button className="btn small" onClick={() => setDrawFor(null)}>Cancel</button>
                  </> : <>
                    <button className="btn small" onClick={() => setDrawFor('new')}>Draw a new box</button>
                    <button className="btn small" disabled={finding || busy} onClick={() => void find()}>{finding ? 'Looking…' : 'Find the answer boxes'}</button>
                    <span className="mb-sep" />
                    <button className="btn small" disabled={!selField?.place} title="Ctrl+C" onClick={() => { setClip(selField); setFlash(`Copied “${selField!.label}”.`); }}>Copy</button>
                    <button className="btn small" disabled={!clip?.place} title="Ctrl+V" onClick={paste}>Paste</button>
                    <button className="btn small" disabled={!clip || !selField || clip.key === selField.key} title="Ctrl+Shift+V: the kind and rules, not the name or place" onClick={pasteSettings}>Paste settings</button>
                    <button className="btn small" disabled={!selField?.place} aria-expanded={!!repeat} onClick={() => setRepeat(repeat ? null : { n: 4, dir: 'across', gap: 0 })}>Repeat…</button>
                    <span className="grow" />
                    <Help label="Keys">Arrow keys move the picked box. With Shift, 10 points at a time. With Alt, they resize it.</Help>
                    <button className="btn small primary" onClick={() => { setMoving(false); setDrawFor(null); setRepeat(null); }}>Done moving</button>
                  </>}
                </div>
              )}
              {repeat && selField?.place && (
                <div className="move-bar" role="group" aria-label="Repeat the selected box">
                  <label className="field"><span>More boxes</span><input type="number" min={1} max={60} value={repeat.n} onChange={(e) => setRepeat({ ...repeat, n: Math.max(1, Math.min(60, Number(e.target.value) || 1)) })} /></label>
                  <label className="field"><span>Going</span><select value={repeat.dir} onChange={(e) => setRepeat({ ...repeat, dir: e.target.value as 'across' | 'down' })}><option value="across">Across</option><option value="down">Down</option></select></label>
                  <label className="field"><span>Gap, points</span><input type="number" min={0} max={200} step={0.5} value={repeat.gap} onChange={(e) => setRepeat({ ...repeat, gap: Math.max(0, Number(e.target.value) || 0) })} /></label>
                  <span className="grow" />
                  <button className="btn small" onClick={() => setRepeat(null)}>Cancel</button>
                  <button className="btn small primary" onClick={doRepeat}>Make {repeat.n} more</button>
                </div>
              )}</>}
              found={found ? found.fields.map((f) => ({ key: f.key, label: f.label, type: f.type, place: f.place, keep: found.keep.has(f.key) })) : []} onToggleFound={toggleFound}
              onPlace={(k, place) => setField(k, { place })}
              goto={goto} onPageShown={(pg) => { setViewPage(pg); if (listPage !== 'all' && shownPage !== 'all') setListPage(pg); }}
              onSelect={(k, scroll = true) => { setSel(k); if (scroll && listOpen) setTimeout(() => document.getElementById(`field-${k}`)?.scrollIntoView({ block: 'center', behavior: 'smooth' }), 30); }}
              also={toColumn ? column.map((f) => f.key) : undefined}
              picked={wide ? null : pick} />
          </section>}

          <div className="fe-side col">
            {wide && pick && <section key={selField!.key} className="card fe-picked" role="dialog" aria-label="The picked box">{pick}</section>}
            {(finding || found) && (
              <section className="card found" role="region" aria-label="Answer boxes found on the form">
                {finding ? <div role="status"><b>Looking for the answer boxes</b><span className="cf-run" /></div>
                  : found && !found.fields.length ? <><div role="status"><b>No {draft.fields.some((f) => f.place) ? 'more ' : ''}answer boxes found</b></div>
                    <div className="row"><button className="btn small" onClick={() => setFound(null)}>Close</button><button className="btn small primary" onClick={() => { setFound(null); setMoving(true); setDrawFor('new'); }}>Draw one</button></div></>
                  : found && <>
                    <div className="row between"><b role="status">{plural(found.fields.length, 'answer box', 'answer boxes')} found</b>
                      <button className="btn link small" onClick={() => setFound({ ...found, keep: found.keep.size === found.fields.length ? new Set() : new Set(found.fields.map((f) => f.key)) })}>{found.keep.size === found.fields.length ? 'Untick all' : 'Tick all'}</button></div>
                    <ul className="found-list">{found.fields.map((f) => (
                      <li key={f.key}><label className="check">
                        <input type="checkbox" checked={found.keep.has(f.key)} onChange={() => toggleFound(f.key)} />
                        <span><b>{f.label}</b> <span className="small muted">{TYPES.find(([v]) => v === f.type)?.[1]}{f.bind ? `, ${[...(isOffice(f) ? OFFICE_BINDS : BINDS)].find(([v]) => v === f.bind)?.[1]?.toLowerCase() ?? ''}` : ''}{isOffice(f) ? ', office use' : ''}{f.signer ? `, signed by the ${f.signer === 'candidate' ? 'pilot' : 'examiner'}` : ''}{found.pages > 1 ? ` · page ${f.place.page + 1}` : ''}</span></span>
                      </label></li>
                    ))}</ul>
                    <div className="row">
                      <button className="btn primary small" disabled={!found.keep.size} onClick={addFound}>Add {plural(found.keep.size, 'box', 'boxes')}</button>
                      <button className="btn small" onClick={() => setFound(null)}>Dismiss</button>
                    </div>
                  </>}
              </section>
            )}
            {tpl.pdf && <section className={`card fe-check${todo.length ? ' todo' : ''}`} aria-label="Page-by-page check">
              {todo.length > 0 ? <><div className="row between"><h2>Pages</h2><span className="badge b-due30" role="status">{todo.length} of {checks.length} not ready</span></div>{pageChecks}</>
                : <details><summary><b>Pages</b><span className="small ok-text" role="status">{checks.length === 1 ? 'Ready' : `All ${checks.length} ready`}</span></summary>{pageChecks}</details>}
            </section>}
            <section className="card col form-edit-fields">
              <div className="row between"><h2>{things} ({draft.fields.length})</h2>
                <button className="btn small" onClick={addField}>{tpl.pdf ? 'Add off the page' : 'Add a question'}</button></div>
              {tpl.pdf && draft.fields.length > 0 && <div className="row fe-view">
                <div className="seg" role="group" aria-label="Show"><button type="button" aria-pressed={!listOpen} onClick={() => setListOpen(false)}>By part</button><button type="button" aria-pressed={listOpen} onClick={() => setListOpen(true)}>Every box</button></div>
                {listOpen && tpl.pdf.pages.length > 1 && <select className="cf-select" aria-label="Show the boxes of" value={String(shownPage)} onChange={(e) => { const v = e.target.value === 'all' ? 'all' as const : Number(e.target.value); setListPage(v); if (v !== 'all') setGoto({ page: v, n: Date.now() }); }}>
                  {tpl.pdf.pages.map((_, i) => <option key={i} value={i}>Page {i + 1} ({draft.fields.filter((f) => f.place?.page === i).length})</option>)}
                  {draft.fields.some((f) => !f.place) && <option value="-1">Off the page ({draft.fields.filter((f) => !f.place).length})</option>}
                  <option value="all">All pages ({draft.fields.length})</option>
                </select>}
              </div>}
              {draft.fields.length === 0 && !found && !finding && <div className="cf-empty"><b>{tpl.pdf ? 'No boxes yet' : 'No questions yet'}</b>
                {tpl.pdf && <button className="btn" onClick={() => void find()}>Find the answer boxes</button>}</div>}
              {tpl.pdf && draft.fields.length > 0 && !listOpen
                ? <PartsList fields={draft.fields} page={viewPage} pages={tpl.pdf.pages.length} steps={steps} sel={sel}
                    onPart={(f) => { setSel(f.key); setAllFor(f.key); }} onBox={(k) => { setSel(k); setAllFor(null); }} />
                : draft.fields.map((f, i) => (shownPage !== 'all' && (f.place?.page ?? -1) !== shownPage && sel !== f.key ? null :
                  <FieldRow key={f.key} f={f} i={i} last={i === draft.fields.length - 1} selected={sel === f.key} fromPdf={!!tpl.pdf} steps={steps}
                    fns={rowFns} drawing={drawFor === f.key} copyLabel={f.copyOf ? labelOf.get(f.copyOf) ?? f.copyOf : undefined} />
                ))}
            </section>
          </div>
        </div>
      </AllFields.Provider>}

      {trying && tpl.pdf && <TryOut id={id} stamp={tpl.updatedAt ?? ''} fields={draft.fields} onClose={() => setTrying(false)} />}
      {asking && <Modal title={asking === 'leave' ? 'Leave without saving?' : 'Delete this draft?'} onClose={() => setAsking(null)}>
        <p className="cf-p">{asking === 'leave' ? `Your changes to ${tpl.name} are not saved.` : `${tpl.name} and its boxes are removed.`}</p>
        <div className="row cf-end"><button className="btn" onClick={() => setAsking(null)}>Cancel</button>
          {asking === 'leave' ? <button className="btn primary" onClick={() => navigate('/forms')}>Leave</button> : <button className="btn danger" disabled={busy} onClick={() => { setAsking(null); void remove(); }}>Delete</button>}</div>
      </Modal>}
      {publishing && <PublishBox version={(tpl.version ?? 0) + 1} changes={changesOf(tpl.published ?? [], draft.fields)} busy={busy} err={err} onCancel={() => setPublishing(false)} onPublish={(n) => void publish(n)} />}
    </div>
  );
}

/** Room for the picked box's settings beside the page; otherwise they open on the page, next to the box. */
function useWide() {
  const q = '(min-width: 1280px)';
  const [w, setW] = useState(() => typeof matchMedia === 'function' && matchMedia(q).matches);
  useEffect(() => { const m = matchMedia(q); const on = () => setW(m.matches); m.addEventListener('change', on); return () => m.removeEventListener('change', on); }, []);
  return w;
}
