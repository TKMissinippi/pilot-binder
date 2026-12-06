// Heavy PDF work off the server's one thread. The server answers everyone from a single thread, so reading the text
// of a 300-page scan, adding the invisible text layer to a document being opened, or drawing a signed check form
// made everyone else wait while it ran (the nightly stress test measures this). These jobs now run in a worker
// thread with its own event loop; the server only waits for the answer.
//
// One worker, started on first use and kept. If it dies (a bad PDF that crashes the reader), the jobs it had are
// tried once more on a new worker, then fail; the server itself carries on.
// PB_OFFTHREAD=off runs everything on the main thread as before (and the unit tests do, for speed).
import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import type { JOBS } from './offthreadWorker.js';

type Jobs = typeof JOBS;
type Pending = { id: number; job: keyof Jobs; args: unknown[]; resolve: (v: any) => void; reject: (e: unknown) => void; tries: number };

let worker: Worker | null = null;
let seq = 0;
const pending = new Map<number, Pending>();

const enabled = () => (process.env.PB_OFFTHREAD ?? (process.env.VITEST ? 'off' : 'on')) !== 'off';

function start(): Worker {
  const here = import.meta.url;
  const ts = here.endsWith('.ts');
  // Built (dist): the compiled .js beside this file. From source (tests, npm run dev): the .ts, loaded through tsx.
  const w = new Worker(fileURLToPath(new URL(ts ? './offthreadWorker.ts' : './offthreadWorker.js', here)), ts ? { execArgv: ['--import', 'tsx'] } : {});
  w.unref();
  w.on('message', (m: { id: number; ok: boolean; result?: unknown; error?: { message: string; name?: string; statusCode?: number } }) => {
    const p = pending.get(m.id);
    if (!p) return;
    pending.delete(m.id);
    if (!pending.size) w.unref();
    if (m.ok) p.resolve(revive(m.result));
    else p.reject(Object.assign(new Error(m.error!.message), { name: m.error!.name ?? 'Error', ...(m.error!.statusCode ? { statusCode: m.error!.statusCode } : {}) }));
  });
  const died = (why: unknown) => {
    if (worker !== w) return;
    worker = null;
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

function send(p: Pending) {
  worker ??= start();
  worker.ref();
  pending.set(p.id, p);
  worker.postMessage({ id: p.id, job: p.job, args: p.args });
}

/** Byte arrays cross between threads as plain Uint8Arrays: make them Buffers again, as the code expects. */
export function revive(v: unknown): unknown {
  if (v instanceof Uint8Array) return Buffer.from(v.buffer, v.byteOffset, v.byteLength);
  if (Array.isArray(v)) return v.map(revive);
  if (v && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, revive(x)]));
  return v;
}

/** Runs a job off the main thread (or on it, when turned off). */
export function offthread<K extends keyof Jobs>(job: K, ...args: Parameters<Jobs[K]>): ReturnType<Jobs[K]> {
  if (!enabled()) return import('./offthreadWorker.js').then((m) => (m.JOBS[job] as any)(...args)) as ReturnType<Jobs[K]>;
  return new Promise((resolve, reject) => send({ id: ++seq, job, args, resolve, reject, tries: 0 })) as ReturnType<Jobs[K]>;
}

/** Stops the worker (shutting down, and tests). */
export async function stopOffthread() {
  const w = worker;
  worker = null;
  for (const p of pending.values()) p.reject(new Error('The server is shutting down.'));
  pending.clear();
  if (w) await w.terminate();
}
