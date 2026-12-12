// Admin tools > Training setup: carry everything configured about training from one install to another (the beta to
// the real binder). Export downloads one file; Import shows what the file would add or change, and takes it in only
// when the admin says so. People, records and documents are never in the file.
import { useEffect, useState } from 'react';
import { api, ApiError } from '../api';
import { Flash, fmtTime, useAction, ROLE_LABEL } from '../ui';

interface Summary { exportedAt: string; source: string | null; items: number; tags: number; validityRules: number; kinds: number; forms: number; reminders: number; sections: number; essential: number }
interface Result { added: Record<string, number>; changed: Record<string, number>; switchedOff: Record<string, number>; skipped: string[]; fresh: boolean }

const list = (r: Record<string, number>) => Object.entries(r).filter(([, n]) => n > 0).map(([k, n]) => `${n} ${k}`).join(', ');

export function TrainingSetup() {
  const [file, setFile] = useState<{ name: string; data: unknown } | null>(null);
  const [preview, setPreview] = useState<{ summary: Summary; result: Result } | null>(null);
  const [flash, setFlash] = useState<string | null>(null);
  const act = useAction();

  async function choose(f: File | undefined) {
    setPreview(null); setFile(null); act.setErr(null);
    if (!f) return;
    let data: unknown;
    try { data = JSON.parse(await f.text()); } catch { act.setErr('This is not a training setup file from PTR.'); return; }
    const r = await act.run(() => api.post<{ summary: Summary; result: Result }>('/training-setup/preview', data));
    if (r) { setFile({ name: f.name, data }); setPreview(r); }
  }
  async function apply() {
    if (!file) return;
    const r = await act.run(() => api.post<{ summary: Summary; result: Result }>('/training-setup/import', file.data));
    if (r) {
      const did = [list(r.result.added) && `Added ${list(r.result.added)}.`, list(r.result.changed) && `Updated ${list(r.result.changed)}.`].filter(Boolean).join(' ');
      setFlash(did || 'Nothing to change: this install already matches the file.');
      setFile(null); setPreview(null);
    }
  }
  const nothing = preview && !list(preview.result.added) && !list(preview.result.changed) && !list(preview.result.switchedOff);

  return (
    <div className="col" style={{ gap: 16 }}>
      <div>
        <h1>Training setup</h1>
        <div className="muted small">Carry your licences, certificates and training, validity rules, tags, binder layout, check forms, reminders and access levels from one PTR to another, for example from the beta to the real binder. Pilots, staff accounts, records and documents are never in this file (to bring people over, use Move to the real server below).</div>
      </div>
      <Flash msg={flash} onClose={() => setFlash(null)} />
      {act.err && <div className="flash err" role="alert">{act.err}</div>}

      <section className="card col" style={{ gap: 8 }}>
        <h2>Export</h2>
        <div className="small">Downloads this binder's training setup as one file.</div>
        <div><a className="btn primary" href="/api/training-setup/export" download>Export training setup</a></div>
      </section>

      <section className="card col" style={{ gap: 8 }}>
        <h2>Import</h2>
        <div className="small">Choose a file exported from another PTR. You'll see what it changes before anything is saved. Items are matched by name: nothing is deleted, and importing the same file again changes nothing.</div>
        <div><input type="file" accept=".json,application/json" aria-label="Training setup file" disabled={act.busy} onChange={(e) => choose(e.target.files?.[0])} /></div>
        {preview && (
          <div className="col" style={{ gap: 6 }}>
            <div className="small"><b>{file?.name}</b>, exported {fmtTime(preview.summary.exportedAt)}{preview.summary.source ? ` from ${preview.summary.source}` : ''}: {preview.summary.items} licences, certificates and training items ({preview.summary.essential} essential), {preview.summary.tags} tags, {preview.summary.validityRules} company validity rules, {preview.summary.forms} check forms, {preview.summary.reminders} reminders.</div>
            {nothing ? <div className="small">This binder already matches the file. Nothing to import.</div> : <ul className="small">
              {list(preview.result.added) && <li>Adds {list(preview.result.added)}.</li>}
              {list(preview.result.changed) && <li>Updates {list(preview.result.changed)}.</li>}
              {list(preview.result.switchedOff) && <li>Switches off {list(preview.result.switchedOff)} that the file does not have (this binder has no pilots yet).</li>}
            </ul>}
            {preview.result.skipped.length > 0 && <details className="small"><summary>{preview.result.skipped.length} things can't be brought in</summary><ul>{preview.result.skipped.map((s) => <li key={s}>{s}</li>)}</ul></details>}
            {!nothing && <div className="row" style={{ gap: 8 }}><button className="btn primary" disabled={act.busy} onClick={apply}>Import</button><button className="btn" onClick={() => { setPreview(null); setFile(null); }}>Cancel</button></div>}
          </div>
        )}
      </section>
    </div>
  );
}
