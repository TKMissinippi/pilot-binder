// Admin tools > Training setup: carry everything configured about training from one install to another (the beta to
// the real binder). Export downloads one file; Import shows what the file would add or change, and takes it in only
// when the admin says so. People, records and documents are never in the file.
import { useEffect, useState } from 'react';
import { api, ApiError } from '../api';
import { fmtTime, useAction, ROLE_LABEL } from '../ui';
import { FileButton, Said, Search } from './adminKit';

interface Summary { exportedAt: string; source: string | null; items: number; tags: number; validityRules: number; kinds: number; forms: number; reminders: number; sections: number; essential: number }
interface Result { added: Record<string, number>; changed: Record<string, number>; switchedOff: Record<string, number>; skipped: string[]; fresh: boolean }

const list = (r: Record<string, number>) => Object.entries(r).filter(([, n]) => n > 0).map(([k, n]) => `${n} ${k}`).join(', ');

export function TrainingSetup() {
  const [file, setFile] = useState<{ name: string; data: unknown } | null>(null);
  const [preview, setPreview] = useState<{ summary: Summary; result: Result } | null>(null);
  const [flash, setFlash] = useState<string | null>(null);
  const act = useAction();

  async function choose(f: File) {
    setPreview(null); setFile(null); act.setErr(null);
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
    <>
      <h1>Training setup</h1>
      <Said msg={flash} onClose={() => setFlash(null)} err={act.err} onErr={() => act.setErr(null)} />
      <section className="card col">
        <div className="row between">
          <div><h2>Copy the setup to another PTR</h2><div className="small muted">Items, tags, rules, forms and reminders. No people or records.</div></div>
          <div className="row" style={{ gap: 8 }}><FileButton label="Training setup file" accept=".json,application/json" disabled={act.busy} onFile={choose}>Import a file</FileButton><a className="btn primary" href="/api/training-setup/export" download>Export training setup</a></div>
        </div>
        {preview && (
          <div className="setup-box col" style={{ gap: 8 }}>
            <div className="small"><b>{file?.name}</b>, exported {fmtTime(preview.summary.exportedAt)}{preview.summary.source ? ` from ${preview.summary.source}` : ''}: {preview.summary.items} licences, certificates and training items ({preview.summary.essential} essential), {preview.summary.tags} tags, {preview.summary.validityRules} company validity rules, {preview.summary.forms} check forms, {preview.summary.reminders} reminders.</div>
            {nothing ? <div className="small">This binder already matches the file. Nothing to import.</div> : <ul className="small">
              {list(preview.result.added) && <li>Adds {list(preview.result.added)}.</li>}
              {list(preview.result.changed) && <li>Updates {list(preview.result.changed)}.</li>}
              {list(preview.result.switchedOff) && <li>Switches off {list(preview.result.switchedOff)} that the file does not have (this binder has no pilots yet).</li>}
            </ul>}
            {preview.result.skipped.length > 0 && <details className="small"><summary>{preview.result.skipped.length} {preview.result.skipped.length === 1 ? 'thing' : 'things'} can't be brought in</summary><ul>{preview.result.skipped.map((s) => <li key={s}>{s}</li>)}</ul></details>}
            {!nothing && <div className="row" style={{ gap: 8 }}><button className="btn primary" disabled={act.busy} onClick={apply}>Import</button><button className="btn" onClick={() => { setPreview(null); setFile(null); }}>Cancel</button></div>}
          </div>
        )}
      </section>

      <MoveToServer />
    </>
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
  const [q, setQ] = useState('');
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
  async function choose(f: File) {
    setPreview(null); setFile(null); setDone(null); act.setErr(null);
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
      {r.aerostudies && <li>AeroStudies: {plural(r.aerostudies.links, 'course link')}, {plural(r.aerostudies.matches, 'person', 'people')} matched by hand, {plural(r.aerostudies.documents, 'item')} linked to an AeroStudies document, and the Approve and Assign switches. {r.aerostudies.waits ? 'These are put in place by themselves once this server is connected to AeroStudies.' : ''}{r.aerostudies.syncByItselfWasOn ? ' Automatic updates of accounts and documents were on at the beta. They start off here: check Accounts and documents first, then switch them on in Settings.' : ''}</li>}
    </ul>
  );

  return (
    <section className="card col" style={{ gap: 10 }} aria-label="Move to the real server">
      <h2>Move to the real server</h2>
      <div className="small">Takes the training setup, the people you pick with their binders, and the AeroStudies settings. Passwords and keys stay behind, so everyone signs in again. The file holds personal documents: keep it on a company computer and delete it once imported.</div>
      <div className="row between"><h3>1. Here: pick who to move</h3>{people && <Search label="Search people to move" value={q} onChange={setQ} placeholder="Search people" />}</div>
      {people && (
        <div className="adm-lines" style={{ maxHeight: 340, overflow: 'auto' }}>
          <label className="adm-line check"><span><b>Everyone</b></span><input type="checkbox" checked={picked.size === people.length} onChange={(e) => setPicked(new Set(e.target.checked ? people.map((p) => p.id) : []))} /></label>
          {people.filter((p) => !q || `${p.name} ${p.email}`.toLowerCase().includes(q.toLowerCase())).map((p) => (
            <label key={p.id} className="adm-line">
              <span>{p.name}<span className="sub">{[p.roles.map((r) => ROLE_LABEL[r] ?? r).join(', ') || 'Staff', p.binder ? `${plural(p.records, 'record')}, ${plural(p.documents, 'document')}` : 'no binder', p.demo && 'demo'].filter(Boolean).join(' · ')}</span></span>
              <input type="checkbox" checked={picked.has(p.id)} onChange={() => toggle(p.id)} />
            </label>
          ))}
        </div>
      )}
      <div><button className="btn primary" disabled={act.busy || !people} onClick={download}>Download the move file ({plural(picked.size, 'person', 'people')})</button></div>
      <h3 style={{ marginTop: 10 }}>2. On the real server: import it</h3>
      <div className="small">You see what it brings in first. Anyone already there keeps their access and binder.</div>
      <div><FileButton label="Move file" accept=".json,application/json" disabled={act.busy} onFile={choose}>Choose the move file</FileButton></div>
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
