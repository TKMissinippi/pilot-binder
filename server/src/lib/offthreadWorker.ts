// The other side of lib/offthread.ts: runs in a worker thread, with its own event loop, and does the heavy PDF work
// it is sent. Only the jobs listed here can be run, and each takes plain data and gives plain data back. A job may
// take a function as its last argument for progress: here it posts each piece back to the main thread.
import { parentPort } from 'node:worker_threads';
import { readText, withTextLayer, useRemoteOcr, type OcrResult } from './doctext.js';
import { fillFormPdf } from './formPdf.js';
import { renderFormPdf } from './forms.js';
import { detectFields } from './formDetect.js';
import { readScanPages } from './backscan.js';
import { revive } from './offthread.js';

export const JOBS = {
  readText: (data: Buffer, mime: string) => readText(data, mime),
  withTextLayer: (pdf: Buffer, text: Parameters<typeof withTextLayer>[1]) => withTextLayer(pdf, text),
  fillFormPdf: (o: Parameters<typeof fillFormPdf>[0]) => fillFormPdf(o),
  renderFormPdf: async (o: Parameters<typeof renderFormPdf>[0]) => Buffer.from(await renderFormPdf(o)),
  detectFields: (pdf: Buffer, o: Parameters<typeof detectFields>[1]) => detectFields(pdf, o),
  readScanPages: (data: Buffer, o: Parameters<typeof readScanPages>[1], onPage: Parameters<typeof readScanPages>[2]) => readScanPages(data, o, onPage),
};

// Reading jobs open a whole PDF with pdf.js and decode its pages; they run one at a time, in the order they came, so
// the memory they need does not add up when several come at once (a back-scan, a form and an upload together).
// A back-scan is read in short runs of pages (lib/backscan.ts), so a long one does not hold the others up for long.
// The quick jobs (text layer, filling a form) do not wait for them.
const READING = new Set<keyof typeof JOBS>(['readText', 'detectFields', 'readScanPages']);
let reading: Promise<unknown> = Promise.resolve();
function inTurn<T>(fn: () => Promise<T>): Promise<T> {
  const run = reading.then(fn);
  reading = run.catch(() => {});
  return run;
}

// OCR is not done here: each picture goes to the main thread's engine, so the server only ever has one engine (and one
// copy of its language model) in memory (lib/doctext.ts).
const ocrWaiting = new Map<number, { resolve: (r: OcrResult) => void; reject: (e: unknown) => void }>();
let ocrSeq = 0;
if (parentPort) {
  useRemoteOcr((img) => new Promise<OcrResult>((resolve, reject) => {
    const ocr = ++ocrSeq;
    ocrWaiting.set(ocr, { resolve, reject });
    parentPort!.postMessage({ ocr, img });
  }));
}

type Msg = { id: number; job: keyof typeof JOBS; args: unknown[]; progress?: boolean } | { ocrDone: number; ok: boolean; result?: OcrResult; error?: string };
parentPort?.on('message', async (m: Msg) => {
  if ('ocrDone' in m) {
    const w = ocrWaiting.get(m.ocrDone);
    ocrWaiting.delete(m.ocrDone);
    if (m.ok) w?.resolve(m.result!); else w?.reject(new Error(m.error));
    return;
  }
  try {
    const fn = JOBS[m.job] as (...a: unknown[]) => Promise<unknown>;
    if (!fn) throw new Error(`Unknown job ${String(m.job)}`);
    const args = revive(m.args) as unknown[];
    if (m.progress) args.push((p: unknown) => parentPort!.postMessage({ id: m.id, progress: p }));
    const result = await (READING.has(m.job) ? inTurn(() => fn(...args)) : fn(...args));
    parentPort!.postMessage({ id: m.id, ok: true, result });
  } catch (e) {
    parentPort!.postMessage({ id: m.id, ok: false, error: { message: (e as Error)?.message ?? String(e), name: (e as Error)?.name, statusCode: (e as any)?.statusCode } });
  }
});
