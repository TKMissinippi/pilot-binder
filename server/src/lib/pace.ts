// Keeping the server responsive when many people use it at once. The server answers everyone from one thread,
// so any long stretch of work makes every other person wait (the stress test in e2e/stress measures this).

/** Lets other requests through before carrying on with a long job (backup, trial restore, reconcile). */
export const breathe = () => new Promise<void>((resolve) => setImmediate(resolve));

/** At most `limit` of these at once; the rest wait their turn in order. Used for uploads: 750 scans arriving
 *  together otherwise held about 2 GB in memory and kept everyone's screens waiting behind them. */
export function makeGate(limit: number) {
  let active = 0;
  const queue: (() => void)[] = [];
  return {
    get active() { return active; },
    get waiting() { return queue.length; },
    async run<T>(fn: () => Promise<T>): Promise<T> {
      if (active >= limit) await new Promise<void>((resolve) => queue.push(resolve));
      else active++;
      try { return await fn(); } finally {
        const next = queue.shift();
        if (next) next(); else active--;
      }
    },
  };
}
