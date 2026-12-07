// Heavy PDF work off the server's one thread. The server answers everyone from a single thread, so reading the text
// of a 300-page scan, adding the invisible text layer to a document being opened, or drawing a signed check form
// made everyone else wait while it ran (the nightly stress test measures this). These jobs run in a worker thread
// with its own event loop; the server only waits for the answer.
//
// Memory: every job that reads PDFs with pdf.js (document text, back-scans, finding a form's answer boxes) runs in
// this one worker, so the server holds one copy of the PDF reader (about 100 MB once it has read a page), not one per
// thread. OCR is the exception: the worker sends each picture back here, to the server's one OCR engine
// (lib/doctext.ts). The worker is shut down after IDLE_MS with nothing to do, which gives all its memory back; the
// next job starts a new one (in well under a second).
//
// If the worker dies (a bad PDF that crashes the reader), the jobs it had are tried once more on a new worker, then
// fail; the server itself carries on.
// PB_OFFTHREAD=off runs everything on the main thread as before (and the unit tests do, for speed).
import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import type { JOBS } from './offthreadWorker.js';

type Jobs = typeof JOBS;
type Progress = (p: any) => void;
type Pending = { id: number; job: keyof Jobs; args: unknown[]; resolve: (v: any) => void; reject: (e: unknown) => void; tries: number; progress?: Progress };
type FromWorker =
  | { id: number; ok: boolean; result?: unknown; error?: { message: string; name?: string; statusCode?: number } }
  | { id: number; progress: unknown }
  | { ocr: number; img: Uint8Array };

export const IDLE_MS = 60_000;
let worker: Worker | null = null;
let idleTimer: NodeJS.Timeout | null = null;
let seq = 0;
const pending = new Map<number, Pending>();
/** Workers started so far (tests check that an idle worker is let go and a new one starts). */
export const offthreadStats = { starts: 0 };

const enabled = () => (process.env.PB_OFFTHREAD ?? (process.env.VITEST ? 'off' : 'on')) !== 'off';

function start(): Worker {
  const here = import.meta.url;
  const ts = here.endsWith('.ts');
  offthreadStats.starts++;
  // Built (dist): the compiled .js beside this file. From source (tests, npm run dev): the .ts, loaded through tsx.
  const w = new Worker(fileURLToPath(new URL(ts ? './offthreadWorker.ts' : './offthreadWorker.js', here)), ts ? { execArgv: ['--import', 'tsx'] } : {});
  w.unref();
  w.on('message', (m: FromWorker) => {
    if ('ocr' in m) {
      // A picture to read from a job in the worker: read on the server's one OCR engine (lib/doctext.ts).
      const { ocr, img } = m;
      import('./doctext.js').then((d) => d.ocrHere(Buffer.from(img.buffer, img.byteOffset, img.byteLength))).then(
        (result) => { if (worker === w) w.postMessage({ ocrDone: ocr, ok: true, result }); },
        (e) => { if (worker === w) w.postMessage({ ocrDone: ocr, ok: false, error: String((e as Error)?.message ?? e) }); });
      return;
    }
    const p = pending.get(m.id);
    if (!p) return;
    if ('progress' in m) { try { p.progress?.(revive(m.progress)); } catch { /* the caller's own problem: the job carries on */ } return; }
    pending.delete(m.id);
    if (!pending.size) idle(w);
    if (m.ok) p.resolve(revive(m.result));
    else p.reject(Object.assign(new Error(m.error!.message), { name: m.error!.name ?? 'Error', ...(m.error!.statusCode ? { statusCode: m.error!.statusCode } : {}) }));
  });
  const died = (why: unknown) => {
    if (worker !== w) return;
    worker = null;
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
    const all = [...pending.values()];
    pending.clear();
    for (const p of all) {
      if (p.tries >= 1) p.reject(Object.assign(new Error(`The PDF could not be processed (${(why as Error)?.message ?? why}).`), { statusCode: 422 }));
      else send({ ...p, tries: p.tries + 1 });
    }
  };
  w.on('error', died);
  w.on('exit', (code) => died(new Error(`worker stopped with code ${code}`)));
  return w;
}

/** Nothing left to do: let the process exit if it wants to, and shut the worker down if nothing comes for a while. */
function idle(w: Worker) {
  w.unref();
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    idleTimer = null;
    if (worker !== w || pending.size) return;
    worker = null;
    void w.terminate();
  }, IDLE_MS);
  idleTimer.unref();
}

function send(p: Pending) {
  if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
  worker ??= start();
  worker.ref();
  pending.set(p.id, p);
  worker.postMessage({ id: p.id, job: p.job, args: p.args, progress: !!p.progress });
}

/** Byte arrays cross between threads as plain Uint8Arrays: make them Buffers again, as the code expects. */
export function revive(v: unknown): unknown {
  if (v instanceof Uint8Array) return Buffer.from(v.buffer, v.byteOffset, v.byteLength);
  if (Array.isArray(v)) return v.map(revive);
  if (v && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, revive(x)]));
  return v;
}

/** Runs a job off the main thread (or on it, when turned off). A job whose last argument is a function (a back-scan's
 *  pages, say) calls it with each piece of progress as it goes; the function stays here, on the main thread. */
export function offthread<K extends keyof Jobs>(job: K, ...args: Parameters<Jobs[K]>): ReturnType<Jobs[K]> {
  if (!enabled()) return import('./offthreadWorker.js').then((m) => (m.JOBS[job] as any)(...args)) as ReturnType<Jobs[K]>;
  const all = [...args] as unknown[];
  const progress = typeof all[all.length - 1] === 'function' ? (all.pop() as Progress) : undefined;
  return new Promise((resolve, reject) => send({ id: ++seq, job, args: all, resolve, reject, tries: 0, progress })) as ReturnType<Jobs[K]>;
}

/** Stops the worker (shutting down, and tests). */
export async function stopOffthread() {
  const w = worker;
  worker = null;
  if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
  for (const p of pending.values()) p.reject(new Error('The server is shutting down.'));
  pending.clear();
  if (w) await w.terminate();
}
