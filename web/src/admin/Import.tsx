import { useState, type ReactNode } from 'react';
import { api } from '../api';
import { useAction } from '../ui';
import { FileButton, Said } from './adminKit';

interface Preview {
  token: string; items: { add: string[]; update: { name: string; changes: string[] }[]; unchanged: number; notInFile: string[] };
  newTags: string[]; pilots: { add: { name: string; tags: string[]; email?: string }[]; existing: string[] }; records: { add: number; problems: string[] }; warnings: string[];
}

interface Result { itemsAdded: number; itemsUpdated: number; tagsAdded: number; pilotsAdded: number; recordsAdded: number; recordProblems: string[] }
const many = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

/** Import from the training master spreadsheet: preview everything first, then choose what to apply. */
export function Import() {
  const [p, setP] = useState<Preview | null>(null);
  const [opts, setOpts] = useState({ items: true, pilots: false, records: false });
  const [result, setResult] = useState<Result | null>(null);
  const [useSheet, setUseSheet] = useState<string[]>([]);
  const { busy, err, setErr, run } = useAction();
  async function upload(f: File) {
    setResult(null);
    const fd = new FormData(); fd.append('file', f);
    const r = await run(() => api.upload<Preview>('/import/preview', fd));
    if (r) { setP(r); setUseSheet([]); }
  }
  async function apply() {
    const r = await run(() => api.post<Result>('/import/apply', { token: p!.token, ...opts, updateItems: useSheet }));
    if (r) { setResult(r); setP(null); }
  }
  const List = ({ title, xs }: { title: string; xs: string[] }) => xs.length ? <details><summary className="small">{title} ({xs.length})</summary><ul className="small">{xs.slice(0, 300).map((x) => <li key={x}>{x}</li>)}</ul></details> : null;
  // One kind of thing in the file: a tick to bring it in, how many, and the names underneath.
  const part = (k: keyof typeof opts, title: string, text: ReactNode, more: ReactNode) => (
    <div className="adm-check"><input type="checkbox" id={`imp-${k}`} checked={opts[k]} onChange={(e) => setOpts({ ...opts, [k]: e.target.checked })} style={{ width: 20, height: 20 }} />
      <div className="col"><label htmlFor={`imp-${k}`}><b>{title}</b><span className="small muted" style={{ display: 'block' }}>{text}</span></label>{more}</div></div>
  );
  return (
    <>
      <h1>Import spreadsheet</h1>
      <Said err={err} onErr={() => setErr(null)} />
      <section className="card row between">
        <div><h2>Training master workbook</h2><div className="small muted">You see what is in it before anything is saved.</div></div>
        <div className="row" style={{ gap: 8 }}><a className="btn" href="/api/import/template.xlsx">Blank template</a>
          <FileButton primary label="Workbook (.xlsx)" accept=".xlsx" disabled={busy} onFile={upload}>{busy && !p ? 'Reading…' : 'Choose a workbook'}</FileButton></div>
      </section>
      {p && (
        <section className="card adm-card">
          <h2>What to import</h2>
          {p.warnings.length > 0 && <div style={{ padding: '0 20px 14px' }}><div className="flash warn"><ul style={{ margin: 0, paddingLeft: 18 }}>{p.warnings.slice(0, 20).map((w) => <li key={w}>{w}</li>)}</ul></div></div>}
          {part('items', 'Training items and tags', `${p.items.add.length} new, ${p.items.update.length} different, ${p.items.unchanged} the same`, <>
            <List title="New items" xs={p.items.add} />
            {p.items.update.length > 0 && (
              <details open data-testid="import-changed">
                <summary className="small">Different in the workbook ({p.items.update.length}). PTR's version stays unless you tick it.</summary>
                <ul className="small" style={{ listStyle: 'none', paddingLeft: 0, display: 'grid', gap: 8 }}>{p.items.update.map((u) => (
                  <li key={u.name}><label className="check small"><input type="checkbox" checked={useSheet.includes(u.name)} onChange={(e) => setUseSheet(e.target.checked ? [...useSheet, u.name] : useSheet.filter((x) => x !== u.name))} /><span><b>{u.name}</b>: {u.changes.join(', ')}</span></label></li>
                ))}</ul>
              </details>
            )}
            <List title="In PTR but not in the workbook, left as they are" xs={p.items.notInFile} />
            <List title="New tags" xs={p.newTags} />
          </>)}
          {part('pilots', 'New pilots', `${p.pilots.add.length} new, ${p.pilots.existing.length} already here. No invites are sent.`, <List title="New pilots" xs={p.pilots.add.map((x) => `${x.name}${x.tags.length ? ` (${x.tags.join(', ')})` : ''}`)} />)}
          {part('records', 'Past records', `${p.records.add} to add as approved history${p.records.problems.length ? `, ${many(p.records.problems.length, 'row')} with problems` : ''}`, <List title="Rows with problems" xs={p.records.problems} />)}
          <div className="row" style={{ padding: '14px 20px', borderTop: '1px solid var(--line)' }}><button className="btn primary" disabled={busy || !(opts.items || opts.pilots || opts.records)} onClick={apply}>{busy ? 'Importing…' : 'Import'}</button><button className="btn" onClick={() => setP(null)}>Cancel</button></div>
        </section>
      )}
      {result && (
        <section className="card col" role="status">
          <h2>Imported</h2>
          <div>{[result.itemsAdded && `${many(result.itemsAdded, 'item')} added`, result.itemsUpdated && `${many(result.itemsUpdated, 'item')} updated`, result.tagsAdded && `${many(result.tagsAdded, 'tag')} added`,
            result.pilotsAdded && `${many(result.pilotsAdded, 'pilot')} added`, result.recordsAdded && `${many(result.recordsAdded, 'record')} added`].filter(Boolean).join(', ') || 'Nothing was added or changed'}.</div>
          {result.recordProblems.length > 0 && <div className="flash warn" style={{ display: 'block' }}><b>{many(result.recordProblems.length, 'record')} not brought in</b>
            <ul className="small" style={{ margin: '6px 0 0', paddingLeft: 18 }}>{result.recordProblems.slice(0, 300).map((x) => <li key={x}>{x}</li>)}</ul></div>}
        </section>
      )}
    </>
  );
}
