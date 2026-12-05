// Keeping the server responsive when many people use it at once. The server answers everyone from one thread,
// so any long stretch of work makes every other person wait (the stress test in e2e/stress measures this).

/** Lets other requests through before carrying on with a long job (backup, trial restore, reconcile). */
export const breathe = () => new Promise<void>((resolve) => setImmediate(resolve));

export class GoneError extends Error { statusCode = 499; constructor() { super('The connection closed before the server got to it.'); } }

/** At most `limit` of these at once; the rest wait their turn in order. A waiter whose connection closes
 *  (pass its signal) leaves the queue, so a phone that gives up never holds a place. Used for uploads: 750 scans
 *  arriving together otherwise held over 2 GB in memory and stalled the server. */
export function makeGate(limit: number) {
  let active = 0;
  const queue: { go: () => void; signal?: AbortSignal }[] = [];
  const release = () => {
    for (;;) {
      const next = queue.shift();
      if (!next) { active--; return; }
      if (next.signal?.aborted) continue;
      next.go();
      return;
    }
  };
  return {
    get active() { return active; },
    get waiting() { return queue.length; },
    async run<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
      if (signal?.aborted) throw new GoneError();
      if (active >= limit) {
        await new Promise<void>((resolve, reject) => {
          const entry = { go: () => { signal?.removeEventListener('abort', gone); resolve(); }, signal };
          const gone = () => { const i = queue.indexOf(entry); if (i >= 0) queue.splice(i, 1); reject(new GoneError()); };
          signal?.addEventListener('abort', gone, { once: true });
          queue.push(entry);
        });
      } else active++;
      try { return await fn(); } finally { release(); }
    },
  };
}

/** Rejects if the promise takes longer than ms or the signal fires first. */
export function within<T>(p: Promise<T>, ms: number, signal: AbortSignal | undefined, onTimeout: () => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => { onTimeout(); reject(Object.assign(new Error('The upload took too long to arrive. Try again on a better connection.'), { statusCode: 408 })); }, ms);
    const gone = () => { clearTimeout(t); reject(new GoneError()); };
    signal?.addEventListener('abort', gone, { once: true });
    p.then((v) => { clearTimeout(t); signal?.removeEventListener('abort', gone); resolve(v); },
      (e) => { clearTimeout(t); signal?.removeEventListener('abort', gone); reject(e); });
  });
}
