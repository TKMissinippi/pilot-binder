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

      <MoveToServer />
    </div>
  );
}

// ---------- Move to the real server (lib/moveBundle.ts) ----------

interface Movable { id: number; name: string; email: string; status: string; binder: boolean; records: number; documents: number; roles: string[]; demo: boolean }
interface PersonResult { name: string; email: string; account: 'added' | 'kept'; binder: 'added' | 'kept' | 'none'; records: number; documents: number }
interface MoveResult { training: Result; people: PersonResult[]; aerostudies: { links: number; matches: number; documents: number; waits: boolean; syncByItselfWasOn: boolean } | null; skipped: string[] }
interface MoveSummary { exportedAt: string; source: string | null; training: Summary; people: { name: string; email: string; records: number; documents: number }[]; aerostudies: { links: number; matches: number } | null }

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function MoveToServer() {
  const [people, setPeople] = useState<Movable[] | null>(null);
  const [picked, setPicked] = useState<Set<number>>(new Set());
  const [file, setFile] = useState<{ name: string; data: unknown } | null>(null);
  const [preview, setPreview] = useState<{ summary: MoveSummary; result: MoveResult } | null>(null);
  const [done, setDone] = useState<MoveResult | null>(null);
  const act = useAction();

  useEffect(() => {
    api.get<Movable[]>('/training-setup/people').then((p) => {
      setPeople(p);
      // Ticked to start with: real people, not the beta's made-up ones.
      setPicked(new Set(p.filter((x) => !x.demo && x.status !== 'disabled').map((x) => x.id)));
    }).catch((e) => act.setErr(e instanceof ApiError ? e.message : 'Could not load the people.'));
  }, []);

  async function download() {
    await act.run(async () => {
      const res = await fetch('/api/training-setup/move-export', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json', 'x-pb-request': '1' }, body: JSON.stringify({ userIds: [...picked] }) });
      if (!res.ok) throw new ApiError(res.status, (await res.json().catch(() => null))?.error ?? `Request failed (${res.status})`);
      const name = /filename="([^"]+)"/.exec(res.headers.get('content-disposition') ?? '')?.[1] ?? 'move-to-server.json';
      const url = URL.createObjectURL(await res.blob());
      const a = document.createElement('a'); a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
    });
  }
  async function choose(f: File | undefined) {
    setPreview(null); setFile(null); setDone(null); act.setErr(null);
    if (!f) return;
    let data: unknown;
    try { data = JSON.parse(await f.text()); } catch { act.setErr('This is not a move file from PTR.'); return; }
    const r = await act.run(() => api.post<{ summary: MoveSummary; result: MoveResult }>('/training-setup/move-preview', data));
    if (r) { setFile({ name: f.name, data }); setPreview(r); }
  }
  async function apply() {
    if (!file) return;
    const r = await act.run(() => api.post<{ summary: MoveSummary; result: MoveResult }>('/training-setup/move-import', file.data));
    if (r) { setDone(r.result); setFile(null); setPreview(null); }
  }
  const toggle = (id: number) => setPicked((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const personLine = (p: PersonResult) => [
    p.account === 'added' ? 'new account' : 'account already here',
    p.binder === 'added' ? `binder with ${plural(p.records, 'record')} and ${plural(p.documents, 'document')}` : p.binder === 'kept' ? 'already has a binder here (left as it is)' : 'no binder',
  ].join(', ');
  const showResult = (r: MoveResult, now: boolean) => (
    <ul className="small">
      {list(r.training.added) && <li>Training setup: {now ? 'adds' : 'added'} {list(r.training.added)}.</li>}
      {list(r.training.changed) && <li>Training setup: {now ? 'updates' : 'updated'} {list(r.training.changed)}.</li>}
      {r.people.map((p) => <li key={p.email}><b>{p.name}</b> ({p.email}): {personLine(p)}.</li>)}
      {r.aerostudies && <li>AeroStudies: {plural(r.aerostudies.links, 'course link')}, {plural(r.aerostudies.matches, 'person', 'people')} matched by hand, {plural(r.aerostudies.documents, 'item')} linked to an AeroStudies document, and the Approve and Assign switches. {r.aerostudies.waits ? 'These are put in place by themselves once this server is connected to AeroStudies.' : ''}{r.aerostudies.syncByItselfWasOn ? ' "Sync by itself" was on at the beta: it starts off here, so check the first Sync with AeroStudies preview, then switch it on.' : ''}</li>}
    </ul>
  );

  return (
    <section className="card col" style={{ gap: 10 }} aria-label="Move to the real server">
      <h2>Move to the real server</h2>
      <div className="small">One file with the training setup, the people you tick (their access, binder, records and documents) and the AeroStudies settings. Make it on the beta, then import it on the real server. No passwords, sign-ins or AeroStudies keys are in it: people sign in again on the new server, and AeroStudies is approved there again. The file holds personal documents: keep it on a company computer and delete it once imported.</div>

      <h3 style={{ margin: '6px 0 0' }}>1. On the beta: make the file</h3>
      {people && (
        <div className="col" style={{ gap: 4 }}>
          {people.map((p) => (
            <label key={p.id} className="row small" style={{ gap: 8, alignItems: 'center' }}>
              <input type="checkbox" checked={picked.has(p.id)} onChange={() => toggle(p.id)} />
              <span><b>{p.name}</b> <span className="muted">{p.email}</span> · {p.roles.map((r) => ROLE_LABEL[r] ?? r).join(', ') || 'Pilot'}{p.binder ? ` · ${plural(p.records, 'record')}, ${plural(p.documents, 'document')}` : ' · no binder'}{p.demo ? ' · demo' : ''}</span>
            </label>
          ))}
        </div>
      )}
      <div><button className="btn primary" disabled={act.busy || !people} onClick={download}>Download the move file ({plural(picked.size, 'person', 'people')})</button></div>

      <h3 style={{ margin: '6px 0 0' }}>2. On the real server: import it</h3>
      <div className="small">You'll see what it brings in before anything is saved. Someone already on this server keeps their access (anything extra from the file is added) and their binder is left as it is. Importing the same file again changes nothing.</div>
      <div><input type="file" accept=".json,application/json" aria-label="Move file" disabled={act.busy} onChange={(e) => choose(e.target.files?.[0])} /></div>
      {act.err && <div className="flash err" role="alert">{act.err}</div>}
      {preview && (
        <div className="col" style={{ gap: 6 }}>
          <div className="small"><b>{file?.name}</b>, made {fmtTime(preview.summary.exportedAt)}{preview.summary.source ? ` on ${preview.summary.source}` : ''}. Importing it:</div>
          {showResult(preview.result, true)}
          {preview.result.skipped.length > 0 && <details className="small"><summary>{plural(preview.result.skipped.length, 'thing')} can't be brought in</summary><ul>{preview.result.skipped.map((s) => <li key={s}>{s}</li>)}</ul></details>}
          <div className="row" style={{ gap: 8 }}><button className="btn primary" disabled={act.busy} onClick={apply}>Import</button><button className="btn" onClick={() => { setPreview(null); setFile(null); }}>Cancel</button></div>
        </div>
      )}
      {done && (
        <div className="col" style={{ gap: 6 }} role="status">
          <div className="small ok-text">Imported.</div>
          {showResult(done, false)}
          <div className="small">Next: in Users and access, press Send invite again for each new person, or they sign in with their company Microsoft account.</div>
        </div>
      )}
    </section>
  );
}
