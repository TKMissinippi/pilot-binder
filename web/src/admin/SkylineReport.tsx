// A training report from Skyline (Excel, or a PDF, scanned or not) made into PTR's own expiry report (PDF). The server
// keeps nothing from the file. A PDF is read on the server, which can take minutes for a long scan, so the window asks
// how far it has got until the report is ready.
import { useEffect, useRef, useState, type DragEvent } from 'react';
import { Window } from './reportPick';

const TYPES = '.xlsx,.pdf,application/pdf,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const opts = { credentials: 'same-origin', headers: { 'x-pb-request': '1' } } as const;

async function failed(res: Response) {
  const d = await res.json().catch(() => null);
  return new Error(d?.error ?? `Could not make the report (${res.status}).`);
}

async function download(res: Response) {
  const name = /filename\*=UTF-8''([^;]+)/.exec(res.headers.get('content-disposition') ?? '')?.[1];
  const a = document.createElement('a');
  a.href = URL.createObjectURL(await res.blob()); a.download = name ? decodeURIComponent(name) : 'Training to plan.pdf'; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  return a.download;
}

/** Sends the file and downloads the report. Null when the window was closed before it was ready. */
async function convert(f: File, qs: string, say: (s: string) => void, signal: AbortSignal): Promise<string | null> {
  const fd = new FormData(); fd.append('file', f);
  const res = await fetch(`/api/reports/expiry/import.pdf?${qs}`, { ...opts, method: 'POST', body: fd, signal });
  if (!res.ok) throw await failed(res);
  if (res.status !== 202) return download(res);
  const { job } = (await res.json()) as { job: string };
  say('Reading the PDF…');
  for (;;) {
    await new Promise((r) => setTimeout(r, 2000));
    if (signal.aborted) return null;
    const p = await fetch(`/api/reports/expiry/import/${job}`, { ...opts, signal });
    if (!p.ok) throw await failed(p);
    if ((p.headers.get('content-type') ?? '').includes('application/pdf')) return download(p);
    const { done, total } = (await p.json()) as { done: number; total: number };
    say(total ? `Reading page ${Math.min(done + 1, total)} of ${total}…` : 'Reading the PDF…');
  }
}

/** The button and its window: pick the file, how far ahead and which training, and the PDF downloads. */
export function SkylineReport({ days: pageDays, practical: pagePractical }: { days: number; practical: boolean }) {
  const [open, setOpen] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const [days, setDays] = useState(pageDays);
  const [practical, setPractical] = useState(pagePractical);
  const [expired, setExpired] = useState(true);
  const [over, setOver] = useState(false);
  const [busy, setBusy] = useState('');   // what it is doing, empty when it isn't
  const [error, setError] = useState('');
  const [saved, setSaved] = useState('');
  const running = useRef<AbortController | null>(null);
  useEffect(() => () => running.current?.abort(), []);
  const close = () => { running.current?.abort(); setBusy(''); setOpen(false); };
  const start = () => { setFile(null); setDays(pageDays); setPractical(pagePractical); setExpired(true); setError(''); setSaved(''); setOpen(true); };
  const take = (f?: File) => { if (f && !busy) { setFile(f); setError(''); setSaved(''); } };
  const drop = (e: DragEvent) => { e.preventDefault(); setOver(false); take(e.dataTransfer.files[0]); };
  async function make() {
    if (!file) return;
    const run = new AbortController();
    running.current = run;
    const say = (s: string) => { if (!run.signal.aborted) setBusy(s); };
    say('Making PDF…'); setError(''); setSaved('');
    try { setSaved(await convert(file, `days=${days}&expired=${expired ? 1 : 0}&preset=${practical ? 'practical' : ''}`, say, run.signal) ?? ''); }
    catch (e) { if (!run.signal.aborted) setError((e as Error).message); } finally { say(''); }
  }
  return (
    <>
      <button type="button" className="btn" onClick={start} data-testid="from-export">Convert Skyline report</button>
      {open && (
        <Window title="Convert a Skyline report" onClose={close}>
          <label className={`rp-drop ${over ? 'over' : ''} ${file ? 'has' : ''}`} onDragOver={(e) => { e.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)} onDrop={drop}>
            <input type="file" className="sr" accept={TYPES} disabled={!!busy} aria-label="Skyline file" onChange={(e) => { take(e.target.files?.[0]); e.target.value = ''; }} />
            <b>{file ? file.name : 'Choose a file'}</b>
            <span className="small muted">{file ? 'Choose a different file' : 'Pilot Training Report (Excel or PDF) or Crew License Report by Pilot (PDF). Scanned copies work too.'}</span>
          </label>
          <div className="rp-set"><span>Period</span><Seg label="Period" value={days} options={[[30, '30 days'], [60, '60 days'], [90, '90 days']]} onChange={setDays} /></div>
          <div className="rp-set"><span>Training</span><Seg label="Training" value={practical} options={[[false, 'All'], [true, 'Practical only']]} onChange={setPractical} /></div>
          <label className="check rp-check"><input type="checkbox" checked={expired} onChange={(e) => setExpired(e.target.checked)} /> Include expired</label>
          {error && <div className="flash err" role="alert">{error}</div>}
          {saved && <div className="flash ok" role="status">Downloaded {saved}</div>}
          <div className="row between rp-foot">
            <span className="small muted">{busy.startsWith('Reading') ? 'A scan takes about a minute for every ten pages. Keep this window open.' : 'The file is not saved in PTR.'}</span>
            <button type="button" className="btn primary" disabled={!file || !!busy} onClick={make}>{busy || 'Download PDF'}</button>
          </div>
        </Window>
      )}
    </>
  );
}

/** One choice out of a few, side by side. */
export function Seg<T extends string | number | boolean>({ label, value, options, onChange }: { label: string; value: T; options: readonly (readonly [T, string])[]; onChange: (v: T) => void }) {
  return (
    <div className="seg rp-seg" role="group" aria-label={label}>
      {options.map(([v, l]) => <button key={String(v)} type="button" aria-pressed={value === v} onClick={() => onChange(v)}>{l}</button>)}
    </div>
  );
}
