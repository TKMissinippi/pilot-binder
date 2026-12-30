// The other side of lib/offthread.ts: runs in a worker thread, with its own event loop, and does the heavy PDF work
// it is sent. It also reads the spreadsheets people upload: a 20,000-row sheet takes about 150 MB while it is read,
// which here goes back when the worker stops, and a sheet too big to read stops the worker, not the server.
// Only the jobs listed here can be run, and each takes plain data and gives plain data back. A job may take a
// function as its last argument for progress: here it posts each piece back to the main thread.
import { parentPort } from 'node:worker_threads';
import { readText, withTextLayer } from './doctext.js';
import { fillFormPdf } from './formPdf.js';
import { renderFormPdf } from './forms.js';
import { detectPages } from './formDetect.js';
import { readScanPages, joinScans } from './backscan.js';
import { revive } from './offthread.js';
import { readingPage } from './reading.js';
import { parseTrainingExport } from './trainingExport.js';
import { parseSchedule } from './rotations.js';
import { parseWorkbook } from './importMaster.js';
import { readMasterLinks } from '../integrations/aerostudies/links.js';

export const JOBS = {
  readText: (data: Buffer, mime: string) => readText(data, mime),
  // The same, saying how far it has got: a long scanned report read for the Reports page.
  readTextProgress: (data: Buffer, mime: string, onPage: (p: { done: number; total: number }) => void) => readText(data, mime, (done, total) => onPage({ done, total })),
  withTextLayer: (pdf: Buffer, text: Parameters<typeof withTextLayer>[1]) => withTextLayer(pdf, text),
  fillFormPdf: (o: Parameters<typeof fillFormPdf>[0]) => fillFormPdf(o),
  detectPages: (pdf: Buffer) => detectPages(pdf),
  renderFormPdf: async (o: Parameters<typeof renderFormPdf>[0]) => Buffer.from(await renderFormPdf(o)),
  joinScans: (fronts: Buffer, backs: Buffer) => joinScans(fronts, backs),
  readScanPages: (data: Buffer, o: Parameters<typeof readScanPages>[1], onPage: Parameters<typeof readScanPages>[2]) => readScanPages(data, o, onPage),
  readingPage: (pdf: Buffer, n: number) => readingPage(pdf, n),
  parseTrainingExport: (xlsx: Buffer) => parseTrainingExport(xlsx),
  parseSchedule: (xlsx: Buffer, codes: Parameters<typeof parseSchedule>[1]) => parseSchedule(xlsx, codes),
  parseWorkbook: (xlsx: Buffer) => parseWorkbook(xlsx),
  readMasterLinks: (xlsx: Buffer) => readMasterLinks(xlsx),
};

// Reading jobs open a whole PDF with pdf.js and decode its pages; they run one at a time, in the order they came, so
// the memory they need does not add up when several come at once (a back-scan, a form and an upload together).
// A back-scan is read in short runs of pages (lib/backscan.ts), so a long one does not hold the others up for long.
// Spreadsheets are read in turn too. The quick jobs (text layer, filling a form) do not wait for them.
const READING = new Set<keyof typeof JOBS>(['readText', 'readTextProgress', 'detectPages', 'readScanPages', 'readingPage', 'parseTrainingExport', 'parseSchedule', 'parseWorkbook', 'readMasterLinks']);
let reading: Promise<unknown> = Promise.resolve();
function inTurn<T>(fn: () => Promise<T>): Promise<T> {
  const run = reading.then(fn);
  reading = run.catch(() => {});
  return run;
}

type Msg = { id: number; job: keyof typeof JOBS; args: unknown[]; progress?: boolean };
parentPort?.on('message', async (m: Msg) => {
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
