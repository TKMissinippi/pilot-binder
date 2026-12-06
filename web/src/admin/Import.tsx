import { useState } from 'react';
import { api } from '../api';
import { useAction } from '../ui';

interface Preview {
  token: string; items: { add: string[]; update: { name: string; changes: string[] }[]; unchanged: number; notInFile: string[] };
  newTags: string[]; pilots: { add: { name: string; tags: string[]; email?: string }[]; existing: string[] }; records: { add: number; problems: string[] }; warnings: string[];
}

/** Import from the training master spreadsheet: preview everything first, then choose what to apply. */
export function Import() {
  const [p, setP] = useState<Preview | null>(null);
  const [opts, setOpts] = useState({ items: true, pilots: false, records: false });
  const [result, setResult] = useState<any>(null);
  const [useSheet, setUseSheet] = useState<string[]>([]);
  const { busy, err, run } = useAction();
  async function upload(f: File) {
    setResult(null);
    const fd = new FormData(); fd.append('file', f);
    const r = await run(() => api.upload<Preview>('/import/preview', fd));
    if (r) { setP(r); setUseSheet([]); }
  }
  async function apply() {
    const r = await run(() => api.post('/import/apply', { token: p!.token, ...opts, updateItems: useSheet }));
    if (r) { setResult(r); setP(null); }
  }
  const List = ({ title, xs }: { title: string; xs: string[] }) => xs.length ? <details><summary className="small">{title} ({xs.length})</summary><ul className="small">{xs.slice(0, 300).map((x) => <li key={x}>{x}</li>)}</ul></details> : null;
  return (
    <>
      <div><h1>Import spreadsheet</h1><div className="muted small">Load pilots and past records from the training master workbook. Nothing changes until you press Apply.</div></div>
      {err && <div className="flash err">{err}</div>}
      <section className="card col">
        <label className="field"><span>Workbook (.xlsx)</span><input type="file" accept=".xlsx" onChange={(e) => e.target.files?.[0] && upload(e.target.files[0])} disabled={busy} /></label>
        <a className="small" href="/api/import/template.xlsx">Download a blank template</a>
      </section>
      {p && (
        <section className="card col">
          <h2>Preview</h2>
          {p.warnings.length > 0 && <div className="flash err"><ul style={{ margin: 0 }}>{p.warnings.slice(0, 20).map((w) => <li key={w}>{w}</li>)}</ul></div>}
          <div className="small">Training items: <b>{p.items.add.length}</b> new, <b>{p.items.update.length}</b> changed, {p.items.unchanged} unchanged.</div>
          <List title="New items" xs={p.items.add} />
          {p.items.update.length > 0 && (
            <details open data-testid="import-changed">
              <summary className="small">Items the spreadsheet would change ({p.items.update.length}). The binder's are kept unless you tick a row.</summary>
              <ul className="small" style={{ listStyle: 'none', paddingLeft: 0 }}>{p.items.update.map((u) => (
                <li key={u.name}><label className="check"><input type="checkbox" checked={useSheet.includes(u.name)} onChange={(e) => setUseSheet(e.target.checked ? [...useSheet, u.name] : useSheet.filter((x) => x !== u.name))} /> Use the spreadsheet's for <b>{u.name}</b>: {u.changes.join(', ')}</label></li>
              ))}</ul>
            </details>
          )}
          <List title="In the app but not in the file (left as they are)" xs={p.items.notInFile} />
          <List title="New tags" xs={p.newTags} />
          <div className="small">Pilots: <b>{p.pilots.add.length}</b> new, {p.pilots.existing.length} already here.</div>
          <List title="New pilots" xs={p.pilots.add.map((x) => `${x.name}${x.tags.length ? ` (${x.tags.join(', ')})` : ''}`)} />
          <div className="small">Past records: <b>{p.records.add}</b> to add{p.records.problems.length ? `, ${p.records.problems.length} rows with problems` : ''}.</div>
          <List title="Record problems" xs={p.records.problems} />
          <h3>Apply</h3>
          <label className="check small"><input type="checkbox" checked={opts.items} onChange={(e) => setOpts({ ...opts, items: e.target.checked })} /> Training items and tags</label>
          <label className="check small"><input type="checkbox" checked={opts.pilots} onChange={(e) => setOpts({ ...opts, pilots: e.target.checked })} /> New pilots (no invites are sent; invite them from Users when ready)</label>
          <label className="check small"><input type="checkbox" checked={opts.records} onChange={(e) => setOpts({ ...opts, records: e.target.checked })} /> Past records (added as approved history from the spreadsheet)</label>
          <div className="row"><button className="btn primary" disabled={busy || !(opts.items || opts.pilots || opts.records)} onClick={apply}>Apply</button><button className="btn" onClick={() => setP(null)}>Cancel</button></div>
        </section>
      )}
      {result && <div className="flash ok">Done: {result.itemsAdded} items added, {result.itemsUpdated} updated, {result.tagsAdded} tags, {result.pilotsAdded} pilots, {result.recordsAdded} records.{result.recordProblems?.length ? ` ${result.recordProblems.length} rows skipped.` : ''}</div>}
    </>
  );
}
