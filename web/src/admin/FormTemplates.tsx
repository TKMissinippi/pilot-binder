// Check form templates (admins): the list of forms, and making a new one from the company's own blank PDF form or as a
// list of questions. Opening one goes to the editor (FormEditor.tsx).
import { useRef, useState } from 'react';
import { api } from '../api';
import { navigate } from '../router';
import type { TrainingItem } from '../types';
import { Loading, Modal, fmtShort, useAction, useLoad } from '../ui';
import { plural, type Tpl } from './formEdit';
import { FormEditor } from './FormEditor';
import { FormIcon, StatusOf } from './formParts';

export function FormTemplates({ path }: { path: string }) {
  const m = path.match(/^\/forms\/(\d+)/);
  return m ? <FormEditor id={Number(m[1])} /> : <TemplateList />;
}

function TemplateList() {
  const list = useLoad(() => api.get<Tpl[]>('/forms/templates/manage'));
  const items = useLoad(() => api.get<TrainingItem[]>('/training'));
  const [adding, setAdding] = useState(false);
  const itemName = (id: number | null) => (id && items.data?.find((i) => i.id === id)?.name) || null;
  const table = (rows: Tpl[], label: string) => (
    <table className="list cf-table" aria-label={label}>
      <thead><tr><th>Form</th><th>Renews</th><th>Status</th><th>Changed</th><th className="end"><span className="sr">Open</span></th></tr></thead>
      <tbody>{rows.map((t) => (
        <tr key={t.id} className="click" onClick={() => navigate(`/forms/${t.id}`)}>
          <td className="cf-what icon"><FormIcon pdf={!!t.pdf} /><a href={`/forms/${t.id}`} onClick={(e) => { e.preventDefault(); e.stopPropagation(); navigate(`/forms/${t.id}`); }}>{t.name}</a>
            <span>{t.pdf ? `${plural(t.pdf.pages.length, 'page')}, ${plural(t.fields.length, 'box', 'boxes')}` : plural(t.fields.length, 'question')}</span></td>
          <td>{itemName(t.itemId) ?? <span className="muted">Picked each time</span>}</td>
          <td><StatusOf t={t} />{t.version ? <span className="cf-ver">v{t.version}</span> : null}</td>
          <td className="small">{fmtShort(t.updatedAt)}</td>
          <td className="end"><span className="chev" aria-hidden="true">›</span></td>
        </tr>
      ))}</tbody>
    </table>
  );
  // What still needs publishing first, then the forms in use; retired ones are folded away at the foot.
  const live = (list.data ?? []).filter((t) => t.status !== 'retired').sort((a, b) => Number(!!b.changed || !b.version) - Number(!!a.changed || !a.version));
  const retired = (list.data ?? []).filter((t) => t.status === 'retired');
  return (
    <div className="cf col">
      <div className="cf-head"><h1>Check form templates</h1><button className="btn primary" onClick={() => setAdding(true)}>New form</button></div>
      <section className="card">
        {!list.data ? <Loading error={list.error} /> : live.length ? table(live, 'Check form templates')
          : <div className="cf-empty"><FormIcon pdf /><b>No forms yet</b><button className="btn" onClick={() => setAdding(true)}>New form</button></div>}
      </section>
      {retired.length > 0 && <details className="card cf-retired"><summary>Retired ({retired.length})</summary>{table(retired, 'Retired forms')}</details>}
      {adding && <NewForm onClose={() => setAdding(false)} />}
    </div>
  );
}

/** A new form: from the company's PDF (chosen or dropped), or as a list of questions with no PDF. */
function NewForm({ onClose }: { onClose: () => void }) {
  const nameBox = useRef<HTMLInputElement>(null);
  const [name, setName] = useState('');
  const [over, setOver] = useState(false);
  const [file, setFile] = useState<string | null>(null);
  const { busy, err, setErr, run } = useAction();
  async function upload(f: File) {
    if (f.type !== 'application/pdf' && !/\.pdf$/i.test(f.name)) { setErr('That file is not a PDF.'); return; }
    setFile(f.name);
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
  return (
    <Modal title="New form" onClose={onClose}>
      <label className="field"><span>Name</span><input value={name} disabled={busy} onChange={(e) => setName(e.target.value)} placeholder="Taken from the PDF if left empty" ref={nameBox} /></label>
      <label className={`cf-drop${over ? ' over' : ''}${busy ? ' busy' : ''}`} onDragOver={(e) => { e.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)}
        onDrop={(e) => { e.preventDefault(); setOver(false); const f = e.dataTransfer.files[0]; if (f && !busy) void upload(f); }}>
        <FormIcon pdf />
        {busy && file ? <><b>Reading {file}</b><span className="cf-run" role="status" aria-label="Reading the form" /></> : <><b>Choose the blank PDF</b><span className="small muted">or drop it here</span></>}
        <input type="file" accept="application/pdf,.pdf" aria-label="Blank form (PDF)" disabled={busy} onChange={(e) => { const f = e.target.files?.[0]; if (f) void upload(f); e.target.value = ''; }} />
      </label>
      {err && <div className="flash err" role="alert">{err}</div>}
      <div className="cf-or"><span className="small muted">No PDF?</span><button className="btn small" disabled={busy} onClick={() => { if (name.trim()) void blank(); else { setErr('Give the form a name first.'); nameBox.current?.focus(); } }}>Build it from questions</button></div>
    </Modal>
  );
}
