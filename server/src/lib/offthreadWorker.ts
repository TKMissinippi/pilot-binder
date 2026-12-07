// The other side of lib/offthread.ts: runs in a worker thread, with its own event loop, and does the heavy PDF work
// it is sent. Only the jobs listed here can be run, and each takes plain data and gives plain data back.
import { parentPort } from 'node:worker_threads';
import { readText, withTextLayer } from './doctext.js';
import { fillFormPdf } from './formPdf.js';
import { renderFormPdf } from './forms.js';
import { detectPages } from './formDetect.js';
import { revive } from './offthread.js';

export const JOBS = {
  readText: (data: Buffer, mime: string) => readText(data, mime),
  withTextLayer: (pdf: Buffer, text: Parameters<typeof withTextLayer>[1]) => withTextLayer(pdf, text),
  fillFormPdf: (o: Parameters<typeof fillFormPdf>[0]) => fillFormPdf(o),
  detectPages: (pdf: Buffer) => detectPages(pdf),
  renderFormPdf: async (o: Parameters<typeof renderFormPdf>[0]) => Buffer.from(await renderFormPdf(o)),
};

parentPort?.on('message', async (m: { id: number; job: keyof typeof JOBS; args: unknown[] }) => {
  try {
    const fn = JOBS[m.job] as (...a: unknown[]) => Promise<unknown>;
    if (!fn) throw new Error(`Unknown job ${String(m.job)}`);
    const result = await fn(...(revive(m.args) as unknown[]));
    parentPort!.postMessage({ id: m.id, ok: true, result });
  } catch (e) {
    parentPort!.postMessage({ id: m.id, ok: false, error: { message: (e as Error)?.message ?? String(e), name: (e as Error)?.name, statusCode: (e as any)?.statusCode } });
  }
});
