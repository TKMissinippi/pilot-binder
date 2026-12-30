// The text in documents: read once in the background, kept encrypted, and used to make PDFs searchable and to
// search inside documents. Everything runs on this server; no page is sent anywhere.
//
// 1. readText(): for each page of a PDF, the text already in it is used when there is enough (a PDF made on a
//    computer). Otherwise the page's scanned images are read with tesseract.js (open-source OCR, English data
//    shipped with the app), and each word's position is mapped back onto the page. JPEG and PNG uploads are read
//    the same way.
// 2. The words and positions are stored gzipped and encrypted with the master key (document_text.layer_enc).
//    The original file is never changed, so its SHA-256 and every integrity check stay as they were.
// 3. withTextLayer(): when a scanned PDF is opened or downloaded, an invisible text layer is added on the fly,
//    so Ctrl+F and copy work and the page looks exactly the same.
// 4. Searching: each distinct word is stored only as a keyed hash (HMAC with a key derived from the master key)
//    in document_words. A search hashes its words the same way. Nobody can read words out of the index.
// 5. startTextWorker(): one document at a time, one page at a time, so a 300-page back-scan never holds up the
//    server. A document that fails is retried a few times and then marked failed; uploads are never held up.
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import fs from 'node:fs';
import path from 'node:path';
import v8 from 'node:v8';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { PDFDocument, StandardFontEmbedder, PDFName, PDFNumber, PDFOperator, StandardFonts, TextRenderingMode, beginText, endText, popGraphicsState, pushGraphicsState, setFontAndSize, setTextMatrix, setTextRenderingMode, showText } from 'pdf-lib';
import type { DB } from '../db/db.js';
import { nowIso } from '../db/db.js';
import { encryptBuffer, decryptBuffer } from '../security/crypto.js';
import { offthread } from './offthread.js';
import { grayPng } from './png.js';

export interface Word { t: string; x: number; y: number; w: number; h: number; /** How sure OCR was of the word, 0 to 100 (only when asked for: ocrImages). */ sure?: number }   // page points, origin bottom-left
export interface PageText { w: number; h: number; source: 'pdf' | 'ocr' | 'none'; words: Word[] }
export interface DocText { pages: PageText[]; confidence: number | null }

export const MAX_PAGES = 400;
export const MAX_ATTEMPTS = 3;
const MIN_PDF_CHARS = 20;          // fewer than this on a page: treat it as a scan and read its images
const MIN_IMAGE_SHARE = 0.15;      // images smaller than this share of the page (logos, stamps) are not read
export const MAX_OCR_PIXELS = 5_000_000; // a page is drawn for OCR at no more than this (letter at 200 dpi is 3.7 million, legal 4.8)

// ---------- OCR engine (Tesseract's WebAssembly build, run in this thread, created on first use) ----------
// Memory: the hosted beta has 512 MB and a small office server may not have much more, so OCR is kept lean.
// - The engine runs in the thread that reads the PDFs (the PDF worker, lib/offthread.ts), straight from
//   tesseract.js-core: no thread of its own, and a page's picture is handed over without being copied between
//   threads. Every job that reads pictures runs in that worker, so the server has one engine and one copy of the
//   language model. (Each thread with its own engine and PDF reader ran the beta out of memory.)
// - The LSTM-only English model (4.0.0_best_int): the engine only ever reads with LSTM, and the default 4.0.0 file
//   also carries the old engine's data, which cost about 90 MB more to load and was never used.
// - The engine is shut down after OCR_IDLE_MS without work, which gives back its WebAssembly memory (that memory only
//   grows while it runs). Starting it again takes about a second.
// - Pages are drawn for OCR at no more than MAX_OCR_PIXELS (see images() in eachPdfPage).
// Reading a page blocks this thread for a second or two; in the PDF worker that is what it is for.
const require = createRequire(import.meta.url);
type Tess = { mod: any; api: any };
let engineP: Promise<Tess> | null = null;
let queue: Promise<unknown> = Promise.resolve();
let waiting = 0;
let idleTimer: NodeJS.Timeout | null = null;
export const OCR_IDLE_MS = 30_000;
/** How many times an engine was started, and whether one is running (tests). */
export const ocrStats = { starts: 0, running: false };

/** The folder of the English model: LSTM only, read from disk inside the app, never downloaded. */
export function ocrLangPath(): string {
  const eng = require('@tesseract.js-data/eng') as { langPath: string };
  const lean = `${eng.langPath}_best_int`;
  return fs.existsSync(path.join(lean, 'eng.traineddata.gz')) ? lean : eng.langPath;
}

async function engine(): Promise<Tess> {
  engineP ??= (async () => {
    // The engine and its feature check come with tesseract.js (its own dependencies).
    const tjs = createRequire(require.resolve('tesseract.js/package.json'));
    const { simd, relaxedSimd } = tjs('wasm-feature-detect') as { simd: () => Promise<boolean>; relaxedSimd: () => Promise<boolean> };
    const build = (await relaxedSimd()) ? 'tesseract-core-relaxedsimd-lstm' : (await simd()) ? 'tesseract-core-simd-lstm' : 'tesseract-core-lstm';
    const mod = await tjs(`tesseract.js-core/${build}`)({ TesseractProgress() {} });
    mod.FS.writeFile('/eng.traineddata', zlib.gunzipSync(fs.readFileSync(path.join(ocrLangPath(), 'eng.traineddata.gz'))));
    const api = new mod.TessBaseAPI();
    const status = api.Init('/', 'eng', 1); // 1: LSTM only
    mod.FS.unlink('/eng.traineddata');      // loaded: the file's copy is not needed
    if (status === -1) throw new Error('The OCR engine could not start.');
    ocrStats.starts++;
    ocrStats.running = true;
    return { mod, api };
  })();
  try { return await engineP; } catch (e) { engineP = null; throw e; }
}
export async function closeOcr() {
  if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
  const e = engineP; engineP = null;
  ocrStats.running = false;
  if (e) { try { const t = await e; t.api.End(); t.api.delete?.(); } catch { /* it failed to start or broke: nothing to stop */ } }
}

export interface OcrWord { text: string; confidence: number; bbox: { x0: number; y0: number; x1: number; y1: number } }
export interface OcrResult { words: OcrWord[]; confidence: number }

/** The words of Tesseract's TSV answer (level 5 rows: left, top, width, height, confidence, text). */
function tsvWords(tsv: string): OcrWord[] {
  const out: OcrWord[] = [];
  for (const line of tsv.split('\n')) {
    const c = line.split('\t');
    if (c[0] !== '5' || c.length < 12) continue;
    const text = c.slice(11).join('\t'), conf = Number(c[10]);
    if (!text.trim() || !(conf > 30)) continue;
    const x0 = Number(c[6]), y0 = Number(c[7]);
    out.push({ text, confidence: conf, bbox: { x0, y0, x1: x0 + Number(c[8]), y1: y0 + Number(c[9]) } });
  }
  return out;
}

/** Reads one image (any format Leptonica reads: JPEG, PNG, PNM). One at a time, in order. */
function ocr(img: Buffer): Promise<OcrResult> {
  if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
  waiting++;
  const run = queue.then(async () => {
    const t = await engine();
    try {
      t.mod.FS.writeFile('/input', img);
      if (t.api.SetImageFile(1, 0) === 1) throw Object.assign(new Error('The OCR engine could not read this picture.'), { statusCode: 422 });
      t.api.Recognize(null);
      const r = { words: tsvWords(t.api.GetTSVText(0)), confidence: t.api.MeanTextConf() as number };
      t.api.Clear();
      return r;
    } catch (e) {
      // A picture the engine choked on may have left it in a bad state: start a fresh one for the next picture.
      if (!(e as any).statusCode) await closeOcr();
      throw e;
    } finally {
      try { t.mod.FS.unlink('/input'); } catch { /* not written */ }
    }
  });
  queue = run.catch(() => {}).finally(() => {
    if (--waiting > 0 || !engineP) return;
    idleTimer = setTimeout(() => { idleTimer = null; if (!waiting) void closeOcr().then(releaseDrawn); }, OCR_IDLE_MS);
    idleTimer.unref();
  });
  return run;
}

// ---------- Page images from a PDF (pdf.js, no canvas) ----------
type Pdfjs = typeof import('pdfjs-dist/legacy/build/pdf.mjs');
// pdf.js decodes black-and-white scans (CCITT Group 4 and JBIG2, what most feeder scanners write in black-and-white
// mode) with its own WebAssembly decoders, read from this folder of the installed package. Without it those pages
// came out with no picture at all: no text, and a back-scan took them for blank backs.
// pdf.js insists on a trailing forward slash, and reads the files with fs, which takes forward slashes on Windows
// too. With path.sep (a backslash on Windows) every PDF failed to open on a Windows server.
const PDFJS_DIR = path.dirname(require.resolve('pdfjs-dist/package.json'));
const pdfjsFolder = (name: string) => path.join(PDFJS_DIR, name).replaceAll('\\', '/') + '/';
const PDFJS_WASM = pdfjsFolder('wasm');
// Drawing a page also needs the standard fonts, character maps and colour profiles that come with pdf.js.
const PDFJS_DATA = { standardFontDataUrl: pdfjsFolder('standard_fonts'), cMapUrl: pdfjsFolder('cmaps'), cMapPacked: true, iccUrl: pdfjsFolder('iccs') };
let pdfjsP: Promise<Pdfjs> | null = null;
const pdfjs = () => (pdfjsP ??= import('pdfjs-dist/legacy/build/pdf.mjs'));
export type M = [number, number, number, number, number, number];
export const mul = (a: M, b: M): M => [a[0] * b[0] + a[2] * b[1], a[1] * b[0] + a[3] * b[1], a[0] * b[2] + a[2] * b[3], a[1] * b[2] + a[3] * b[3], a[0] * b[4] + a[2] * b[5] + a[4], a[1] * b[4] + a[3] * b[5] + a[5]];
export const apply = (m: M, u: number, v: number) => [m[0] * u + m[2] * v + m[4], m[1] * u + m[3] * v + m[5]];

/** An empty 8-bit greyscale PNM (P5) of w x h, which tesseract reads directly; gray is its pixels, in the same memory
 *  (no second copy of the page). */
export function newPgm(w: number, h: number): { pgm: Buffer; gray: Buffer; w: number; h: number } {
  const head = Buffer.from(`P5\n${w} ${h}\n255\n`, 'latin1');
  const pgm = Buffer.alloc(head.length + w * h);
  head.copy(pgm);
  return { pgm, gray: pgm.subarray(head.length), w, h };
}

// A scanned page is drawn at the resolution of its own scan (its sharpest image), within these limits.
const MIN_RENDER_DPI = 150;
const MAX_RENDER_DPI = 200;
const DEFAULT_RENDER_DPI = 200;  // a page with no pictures (drawn shapes, outlined text)

/** Words of OCR'd image pixels mapped onto the page through the image's transform. */
function placeWords(words: OcrWord[], ctm: M, w: number, h: number, sure = false): Word[] {
  return words.map((o) => {
    const [ax, ay] = apply(ctm, o.bbox.x0 / w, 1 - o.bbox.y1 / h);
    const [bx, by] = apply(ctm, o.bbox.x1 / w, 1 - o.bbox.y0 / h);
    return { t: o.text.trim(), x: Math.min(ax, bx), y: Math.min(ay, by), w: Math.abs(bx - ax), h: Math.abs(by - ay), ...(sure ? { sure: o.confidence } : {}) };
  });
}

function getObj(page: any, id: string): Promise<any> {
  const store = id.startsWith('g_') ? page.commonObjs : page.objs;
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`image ${id} did not decode`)), 30_000);
    store.get(id, (v: any) => { clearTimeout(t); resolve(v); });
  });
}

// Memory: drawing a page leaves large blocks behind that are not JavaScript objects: the copy of the canvas's pixels
// (34 MB for a letter page at 300 dpi) and the images pdf.js decoded. Node only gives such a block back when its
// garbage collector next runs a full pass and the event loop has turned once, and with a JavaScript heap as small as
// the PDF worker's (20 MB) a full pass is rare: 80 to 100 MB of pages already read sat in memory during a back-scan,
// and a standalone read of a 24-page scan grew by 15 MB a page. So a full pass is run after each page is drawn: it
// takes a few milliseconds on a heap this small, next to seconds of OCR.
let collect: (() => void) | null | undefined;
export async function releaseDrawn() {
  if (collect === undefined) {
    collect = (globalThis as any).gc ?? null;
    if (!collect) try { v8.setFlagsFromString('--expose-gc'); collect = vm.runInNewContext('gc') as () => void; } catch { collect = null; }
  }
  collect?.();
  await new Promise((r) => setImmediate(r)); // the blocks themselves are freed on the next turn of the event loop
}

/** A picture of a scanned page in greyscale (pgm: the same pixels with a PNM header); ctm places its unit square on the page. */
export interface PageImage { pgm: Buffer; gray: Buffer; w: number; h: number; ctm: M }
/** The picture of a page, and about the scans on it: how many (images covering a good share of the page), how many
 *  of them could not be decoded (a format pdf.js cannot read, or damage), and the resolution the file really holds:
 *  the largest scan's own pixels per inch on the page (null without a scan), not the resolution the page was drawn at. */
export type PageImages = PageImage[] & { undecoded: number; scans: number; sourceDpi: number | null };
/** scansOnly: a page with no scan is not drawn (an empty list). annotations false: the page's own drawing only,
 *  without fillable fields and other annotations drawn over it (reading a blank form's boxes). */
export interface ImagesOptions { scansOnly?: boolean; annotations?: boolean }
/** A straight drawn line, from (x0, y0) to (x1, y1) in page points; boxes are four of them. */
export interface Line { x0: number; y0: number; x1: number; y1: number }
export interface Shapes { lines: Line[]; /** Areas filled in grey or a colour (a shaded heading, a blocked-out cell), in page points. */ fills: { x: number; y: number; w: number; h: number }[] }
export interface PdfPage {
  n: number; total: number; w: number; h: number;
  /** The words of a page that has its own text (made on a computer), or null for a scanned page. */
  pdfWords: Word[] | null;
  /** Every word the page's own text has, however few (labels on a form; empty on a pure scan). */
  textWords: Word[];
  /** The page's straight lines and boxes drawn as vector graphics, in page points (form fields, lib/formDetect.ts). */
  shapes: () => Promise<Shapes>;
  /** Tick boxes printed as small pictures of an empty square (how Word saves a "☐" from some fonts), in page points. */
  squares: () => Promise<{ x: number; y: number; w: number; h: number }[]>;
  /** The page drawn as one greyscale picture, as a viewer shows it (see images() in eachPdfPage). */
  images: (o?: ImagesOptions) => Promise<PageImages>;
}

/** Calls fn for each page of a PDF in turn, from page `from`; fn returning false stops early. Returns the page count. */
export async function eachPdfPage(data: Buffer, fn: (p: PdfPage) => Promise<void | boolean>, o: { from?: number; maxPages?: number } = {}): Promise<number> {
  const lib = await pdfjs();
  const task = lib.getDocument({ data: new Uint8Array(data), isOffscreenCanvasSupported: false, isImageDecoderSupported: false, disableFontFace: true, useSystemFonts: false, verbosity: 0, wasmUrl: PDFJS_WASM, ...PDFJS_DATA } as any);
  const doc = await task.promise;
  try {
    const total = doc.numPages;
    for (let n = o.from ?? 1; n <= Math.min(total, o.maxPages ?? MAX_PAGES); n++) {
      const page = await doc.getPage(n);
      const [x0, y0, x1, y1] = page.view;
      const pw = x1 - x0, ph = y1 - y0;
      const tc = await page.getTextContent();
      const items = tc.items.filter((i: any) => typeof i.str === 'string') as { str: string; transform: number[]; width: number; height: number; fontName?: string }[];
      const chars = items.reduce((s, i) => s + i.str.replace(/\s/g, '').length, 0);
      const textWords: Word[] = [];
      for (const it of items) {
        // Where each word lies along its run of text: by the widths of its letters in a font like the one used (an
        // "i" is a third as wide as an "m", an underscore half the type size), not one letter's average width each.
        const at = glyphOffsets(it.str, (tc.styles as any)?.[it.fontName ?? '']?.fontFamily), all = at[at.length - 1] || 1;
        const along = (k: number) => (it.width * at[k]) / all;
        for (const m of it.str.matchAll(/\S+/g)) textWords.push({ t: m[0], x: it.transform[4] + along(m.index!), y: it.transform[5], w: along(m.index! + m[0].length) - along(m.index!), h: it.height || Math.abs(it.transform[3]) });
      }
      const pdfWords = chars >= MIN_PDF_CHARS ? textWords : null;
      let opsP: Promise<any> | null = null;
      const opList = () => (opsP ??= page.getOperatorList());
      const shapes = async (): Promise<Shapes> => {
        const ops = await opList();
        const O = lib.OPS;
        let ctm: M = [1, 0, 0, 1, 0, 0];
        const stack: M[] = [];
        const lines: Line[] = [];
        const fills: Shapes['fills'] = [];
        // The fill colour as a grey (0 black, 1 white), kept and restored with the placement.
        let tint = 0;
        const tints: number[] = [];
        const FILLS = new Set([O.fill, O.eoFill, O.fillStroke, O.eoFillStroke, O.closeFillStroke, O.closeEOFillStroke]);
        // A fillable field or a comment drawn over the page (an annotation) is not the form's own drawing: it is left
        // out, as it is from the picture of the page. (Its drawing also comes without its place on the page, so its
        // lines would land in the page's corner as boxes that are not there.)
        let note = 0;
        for (let i = 0; i < ops.fnArray.length && lines.length < 20_000; i++) {
          const fn = ops.fnArray[i], args = ops.argsArray[i];
          if (fn === O.beginAnnotation) { note++; continue; }
          if (fn === O.endAnnotation) { note = Math.max(0, note - 1); continue; }
          if (note) continue;
          if (fn === O.save) { stack.push(ctm); tints.push(tint); }
          else if (fn === O.restore) { ctm = stack.pop() ?? ctm; tint = tints.pop() ?? tint; }
          else if (fn === O.transform) ctm = mul(ctm, args as M);
          else if (fn === O.setFillRGBColor && typeof args?.[0] === 'string' && /^#[0-9a-f]{6}$/i.test(args[0])) { const c = parseInt(args[0].slice(1), 16); tint = (0.3 * (c >> 16) + 0.59 * ((c >> 8) & 255) + 0.11 * (c & 255)) / 255; }
          // A drawing kept as a reusable piece (a form XObject: how Word and many form tools write tables) has its own
          // placement, which pdf.js keeps on the "begin" step. Without it those lines land in the wrong place.
          else if (fn === O.paintFormXObjectBegin) { stack.push(ctm); if (Array.isArray(args?.[0]) || ArrayBuffer.isView(args?.[0])) ctm = mul(ctm, Array.from(args[0] as ArrayLike<number>) as M); }
          else if (fn === O.paintFormXObjectEnd) ctm = stack.pop() ?? ctm;
          else if (fn === O.constructPath && args[0] !== O.endPath) {
            lines.push(...pathLines(args[1]?.[0], ctm, FILLS.has(args[0])));
            if (FILLS.has(args[0]) && tint > 0.35 && tint < 0.97 && fills.length < 5000) for (const r of pathRects(args[1]?.[0], ctm)) if (r.w >= 4 && r.h >= 4) fills.push(r);
          }
        }
        return { lines, fills };
      };
      const squares = async () => {
        const ops = await opList();
        const O = lib.OPS;
        let ctm: M = [1, 0, 0, 1, 0, 0];
        const stack: M[] = [];
        let note = 0;
        const small: { id: string; ctm: M }[] = [];
        for (let i = 0; i < ops.fnArray.length; i++) {
          const fn = ops.fnArray[i], args = ops.argsArray[i];
          if (fn === O.beginAnnotation) note++;
          else if (fn === O.endAnnotation) note = Math.max(0, note - 1);
          else if (note) continue;
          else if (fn === O.save) stack.push(ctm);
          else if (fn === O.restore) ctm = stack.pop() ?? ctm;
          else if (fn === O.transform) ctm = mul(ctm, args as M);
          else if (fn === O.paintFormXObjectBegin) { stack.push(ctm); if (Array.isArray(args?.[0]) || ArrayBuffer.isView(args?.[0])) ctm = mul(ctm, Array.from(args[0] as ArrayLike<number>) as M); }
          else if (fn === O.paintFormXObjectEnd) ctm = stack.pop() ?? ctm;
          else if (fn === O.paintImageXObject && Math.abs(ctm[1]) < 0.01 && Math.abs(ctm[2]) < 0.01 && Math.abs(ctm[0]) <= 24 && Math.abs(ctm[3]) <= 24 && Math.abs(ctm[0]) >= 3 && Math.abs(ctm[3]) >= 3) small.push({ id: args[0], ctm });
        }
        const out: { x: number; y: number; w: number; h: number }[] = [];
        const looks = new Map<string, [number, number, number, number] | null>();
        for (const im of small.slice(0, 2000)) {
          if (!looks.has(im.id)) looks.set(im.id, emptySquare(await getObj(page, im.id).catch(() => null)));
          const sq = looks.get(im.id);
          if (!sq) continue;
          const [ax, ay] = apply(im.ctm, sq[0], 1 - sq[3]), [bx, by] = apply(im.ctm, sq[2], 1 - sq[1]);
          out.push({ x: Math.min(ax, bx), y: Math.min(ay, by), w: Math.abs(bx - ax), h: Math.abs(by - ay) });
        }
        return out;
      };
      // A scanned page is read from one picture of the whole page, drawn by pdf.js (the PDF reader in Firefox) the
      // way a viewer shows it: every image, mask, layer, colour space, rotation and drawn shape included. Reading
      // images out of the file one by one broke on scans that store a page as layers (copiers' "compact" PDFs: a
      // background picture plus a text layer masked by the text's shape), which came out as black streaks.
      let drew = false;
      // Lets go of what pdf.js holds for the page and for the document (fonts are kept), and of the memory itself.
      // The page's drawing instructions point at images that are then gone: they are asked for again if needed.
      const letGo = async () => {
        opsP = null;
        page.cleanup();
        await doc.cleanup(true).catch(() => {});
        await releaseDrawn();
      };
      const images = async (io: ImagesOptions = {}): Promise<PageImages> => {
        drew = true;
        const ops = await opList();
        const O = lib.OPS;
        let ctm: M = [1, 0, 0, 1, 0, 0];
        const stack: M[] = [];
        const found: { id: string | null; ctm: M; w: number; h: number }[] = [];
        for (let i = 0; i < ops.fnArray.length; i++) {
          const fn = ops.fnArray[i], args = ops.argsArray[i];
          if (fn === O.save) stack.push(ctm);
          else if (fn === O.restore) ctm = stack.pop() ?? ctm;
          else if (fn === O.transform) ctm = mul(ctm, args as M);
          // A form XObject has its own placement (see shapes()): a scan inside one is found where it really is.
          else if (fn === O.paintFormXObjectBegin) { stack.push(ctm); if (Array.isArray(args?.[0]) || ArrayBuffer.isView(args?.[0])) ctm = mul(ctm, Array.from(args[0] as ArrayLike<number>) as M); }
          else if (fn === O.paintFormXObjectEnd) ctm = stack.pop() ?? ctm;
          else if (fn === O.paintImageXObject) found.push({ id: args[0], ctm, w: args[1], h: args[2] });
          else if (fn === O.paintInlineImageXObject || fn === O.paintImageMaskXObject) found.push({ id: null, ctm, w: args[0]?.width ?? 0, h: args[0]?.height ?? 0 });
        }
        // The page's scans: images covering a good share of it (logos and stamps are left out).
        const scans = found.filter((im) => Math.abs(im.ctm[0] * im.ctm[3] - im.ctm[1] * im.ctm[2]) >= MIN_IMAGE_SHARE * pw * ph);
        let dpi = 0;
        let sourceDpi: number | null = null, largest = 0;
        for (const im of scans) {
          const sw = Math.hypot(im.ctm[0], im.ctm[1]), sh = Math.hypot(im.ctm[2], im.ctm[3]);
          if (sw > 0 && sh > 0) dpi = Math.max(dpi, (im.w / sw) * 72, (im.h / sh) * 72);
          if (sw > 0 && im.w > 0 && sw * sh > largest) { largest = sw * sh; sourceDpi = (im.w / sw) * 72; }
        }
        dpi = dpi ? Math.min(MAX_RENDER_DPI, Math.max(MIN_RENDER_DPI, dpi)) : DEFAULT_RENDER_DPI;
        dpi = Math.min(dpi, 72 * Math.sqrt(MAX_OCR_PIXELS / Math.max(1, pw * ph)));
        // A scan pdf.js could not decode (damage, or a format it lacks) is counted, so the page is never taken for a
        // blank back. Checked before drawing: pdf.js may let go of the decoded images once the page is drawn.
        let undecoded = 0;
        for (const im of scans) {
          if (!im.id) continue;
          const obj = await getObj(page, im.id).catch(() => null);
          if (!obj || (!obj.data && !obj.bitmap)) undecoded++;
        }
        const about = { undecoded, scans: scans.length, sourceDpi };
        if (io.scansOnly && !scans.length) return Object.assign([], about);
        const viewport = page.getViewport({ scale: dpi / 72 });
        const W = Math.max(1, Math.round(viewport.width)), H = Math.max(1, Math.round(viewport.height));
        const canvases = (doc as any).canvasFactory as { create(w: number, h: number): { canvas: any; context: any }; destroy(c: { canvas: any; context: any }): void };
        const { canvas, context } = canvases.create(W, H);
        try {
          context.fillStyle = '#ffffff';
          context.fillRect(0, 0, W, H);
          await page.render({ canvas, canvasContext: context, viewport, background: '#ffffff', ...(io.annotations === false ? { annotationMode: lib.AnnotationMode.DISABLE } : {}) }).promise;
          // The page is drawn: what pdf.js decoded to draw it (35 MB for a copier's layered page, and 16 MB more
          // that it keeps for the whole document) is let go before the greyscale copy is made, not after.
          await letGo();
          // The greyscale goes straight into the PNM handed to OCR, read off the canvas a band of rows at a time: a
          // full-page copy of the colour picture would be four times the size of the greyscale (34 MB at 300 dpi).
          const out = newPgm(W, H);
          const gray = out.gray;
          const BAND = Math.max(1, Math.floor((1 << 20) / W)); // about 4 MB of colour at a time
          for (let y0 = 0, read = 0; y0 < H; y0 += BAND) {
            const rows = Math.min(BAND, H - y0);
            const rgba = context.getImageData(0, y0, W, rows).data as Uint8ClampedArray;
            for (let i = 0, o = y0 * W, end = (y0 + rows) * W; o < end; i += 4, o++) gray[o] = (rgba[i] * 299 + rgba[i + 1] * 587 + rgba[i + 2] * 114) / 1000;
            // The bands already read are only given back by a full pass too (see releaseDrawn): one every 16 MB.
            if ((read += rgba.length) >= 16 << 20 && y0 + BAND < H) { read = 0; await releaseDrawn(); }
          }
          // Where the picture sits on the page: its unit square (origin bottom-left) to page points, through the
          // viewport (which also turns a page saved with /Rotate upright, as a viewer shows it).
          const pt = (x: number, y: number) => viewport.convertToPdfPoint(x, y) as [number, number];
          const p00 = pt(0, H), p10 = pt(W, H), p01 = pt(0, 0);
          const at: M = [p10[0] - p00[0], p10[1] - p00[1], p01[0] - p00[0], p01[1] - p00[1], p00[0], p00[1]];
          return Object.assign([{ ...out, ctm: at }], about);
        } finally {
          canvases.destroy({ canvas, context });
          await letGo();
        }
      };
      const go = await fn({ n, total, w: pw, h: ph, pdfWords, textWords, shapes, squares, images });
      page.cleanup();
      if (drew) await letGo();
      if (go === false) break;
    }
    return total;
  } finally {
    await task.destroy();
  }
}

/** The straight lines of one drawn path (pdf.js path data: 0 move, 1 line, 2 curve, 3 quadratic curve, 4 close).
 *  A filled shape counts only when it is a thin bar, which is how many forms draw their lines. */
/** Whether a small picture is an empty square (a tick box), and where it lies in the picture: the share of its
 *  width and height, from its top-left corner. Its four sides are drawn and its middle is clear. */
function emptySquare(obj: any): [number, number, number, number] | null {
  const w = obj?.width, h = obj?.height, data = obj?.data as Uint8Array | Uint8ClampedArray | undefined;
  if (!data || !w || !h || w * h > 250_000 || w < 4 || h < 4) return null;
  const n = data.length / (w * h);
  const dark = (x: number, y: number) => {
    if (obj.kind === 1) { const row = Math.ceil(w / 8); return !((data[y * row + (x >> 3)] >> (7 - (x & 7))) & 1); }
    const k = (y * w + x) * (n >= 4 ? 4 : n >= 3 ? 3 : 1);
    if (n >= 4 && data[k + 3] < 128) return false;
    return (n >= 3 ? (data[k] + data[k + 1] + data[k + 2]) / 3 : data[k]) < 128;
  };
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (dark(x, y)) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
  const bw = x1 - x0 + 1, bh = y1 - y0 + 1;
  if (x1 < 0 || bw < 4 || bh < 4 || bw > bh * 1.6 || bh > bw * 1.6) return null;
  // Each side: the share of its row or column of the outline that is drawn, allowing for a line a few dots thick.
  const t = Math.max(1, Math.round(Math.min(bw, bh) * 0.2));
  const side = (horiz: boolean, at: number, dir: number) => {
    let on = 0; const len = horiz ? bw : bh;
    for (let i = 0; i < len; i++) { let hit = false; for (let d = 0; d < t && !hit; d++) hit = horiz ? dark(x0 + i, at + dir * d) : dark(at + dir * d, y0 + i); if (hit) on++; }
    return on / len;
  };
  if (Math.min(side(true, y0, 1), side(true, y1, -1), side(false, x0, 1), side(false, x1, -1)) < 0.8) return null;
  let inner = 0, all = 0;
  for (let y = y0 + t + 1; y <= y1 - t - 1; y++) for (let x = x0 + t + 1; x <= x1 - t - 1; x++) { all++; if (dark(x, y)) inner++; }
  if (!all || inner / all > 0.05) return null;
  return [x0 / w, y0 / h, (x1 + 1) / w, (y1 + 1) / h];
}

const FONT_LIKE = { serif: StandardFonts.TimesRoman, monospace: StandardFonts.Courier, 'sans-serif': StandardFonts.Helvetica } as const;
const glyphWidth = new Map<string, number>();
/** The distance from the start of a run of text to each of its letters (and its end), in a standard font like its
 *  own (pdf.js says only whether the font is serif, sans-serif or monospace), at one point. */
export function glyphOffsets(t: string, family?: string): number[] {
  const font = FONT_LIKE[family as keyof typeof FONT_LIKE] ?? StandardFonts.Helvetica;
  const out = [0];
  for (const ch of t) {
    const k = font + ch;
    let w = glyphWidth.get(k);
    if (w == null) {
      try { w = StandardFontEmbedder.for(font as any).widthOfTextAtSize(ch, 1); } catch { w = 0.5; }
      if (!(w > 0)) w = ch.trim() ? 0.5 : 0.25;
      glyphWidth.set(k, w);
    }
    for (let i = 0; i < ch.length; i++) out.push(out[out.length - 1] + (i === ch.length - 1 ? w : 0)); // (index by UTF-16 unit, as matchAll does)
  }
  return out;
}

/** The bounds of each part of a path drawn straight (a filled box), in page points. */
function pathRects(data: ArrayLike<number> | undefined, ctm: M): { x: number; y: number; w: number; h: number }[] {
  const out: { x: number; y: number; w: number; h: number }[] = [];
  if (!data) return out;
  let pts: number[][] = [];
  const close = () => { if (pts.length >= 3) { const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]); out.push({ x: Math.min(...xs), y: Math.min(...ys), w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys) }); } pts = []; };
  for (let k = 0; k < data.length;) {
    const op = data[k++];
    if (op === 0) { close(); pts.push(apply(ctm, data[k], data[k + 1])); k += 2; }
    else if (op === 1) { pts.push(apply(ctm, data[k], data[k + 1])); k += 2; }
    else if (op === 2) { pts.push(apply(ctm, data[k + 4], data[k + 5])); k += 6; }
    else if (op === 3) { pts.push(apply(ctm, data[k + 2], data[k + 3])); k += 4; }
    else if (op === 4) continue;
    else break;
  }
  close();
  return out;
}

function pathLines(data: ArrayLike<number> | undefined, ctm: M, filled: boolean): Line[] {
  if (!data) return [];
  const out: Line[] = [];
  const subs: number[][][] = [];
  let cur: number[][] = [];
  for (let k = 0; k < data.length;) {
    const op = data[k++];
    if (op === 0) { if (cur.length) subs.push(cur); cur = [apply(ctm, data[k], data[k + 1])]; k += 2; }
    else if (op === 1) { cur.push(apply(ctm, data[k], data[k + 1])); k += 2; }
    else if (op === 2) { cur.push([NaN, NaN], apply(ctm, data[k + 4], data[k + 5])); k += 6; }
    else if (op === 3) { cur.push([NaN, NaN], apply(ctm, data[k + 2], data[k + 3])); k += 4; }
    else if (op === 4) { if (cur.length) cur.push(cur[0]); }
    else break;
  }
  if (cur.length) subs.push(cur);
  for (const pts of subs) {
    if (filled) {
      // A thin filled bar: its long middle line.
      if (pts.some((p) => Number.isNaN(p[0]))) continue;
      const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
      const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
      if (y1 - y0 <= 3 && x1 - x0 >= 6) out.push({ x0, y0: (y0 + y1) / 2, x1, y1: (y0 + y1) / 2 });
      else if (x1 - x0 <= 3 && y1 - y0 >= 6) out.push({ x0: (x0 + x1) / 2, y0, x1: (x0 + x1) / 2, y1 });
      continue;
    }
    for (let j = 1; j < pts.length; j++) {
      const a = pts[j - 1], b = pts[j];
      if (Number.isNaN(a[0]) || Number.isNaN(b[0])) continue;
      out.push({ x0: a[0], y0: a[1], x1: b[0], y1: b[1] });
    }
  }
  return out;
}

/** OCR of a page's images, with the words placed on the page. */
const SIDEWAYS_BELOW = 60;  // OCR confidence under which a page is also read turned a quarter each way
const SIDEWAYS_MARGIN = 10; // how much clearer a turned reading must be to be kept

/** The image turned a quarter clockwise (1), a quarter anticlockwise (-1) or upside down (2), with a transform that
 *  still places it on the page. */
export function quarterTurn(im: PageImage, turn: 1 | -1 | 2): PageImage {
  const { w, h, gray } = im;
  if (turn === 2) { const t = newPgm(w, h); gray.copy(t.gray); t.gray.reverse(); return { ...t, ctm: mul(im.ctm, [-1, 0, 0, -1, 1, 1]) }; }
  const t = newPgm(h, w);
  const out = t.gray;
  // New image: h wide, w tall.
  for (let y = 0; y < w; y++) for (let x = 0; x < h; x++) {
    out[y * h + x] = turn === 1 ? gray[(h - 1 - x) * w + y] : gray[x * w + (w - 1 - y)];
  }
  // Unit square of the turned image to the unit square of the original, then the original's transform.
  const r: M = turn === 1 ? [0, 1, -1, 0, 1, 0] : [0, -1, 1, 0, 0, 1];
  return { ...t, ctm: mul(im.ctm, r) };
}

// Memory: a page's picture goes to the OCR engine as a PNG, not as the PGM itself. On its way the picture is copied
// four times (PDF worker to server, tesseract.js's own copy, server to the engine's thread, and into the engine's
// file system), and those copies wait for each thread's garbage collector: 30 to 50 MB of them sat in memory during a
// back-scan. A scanned page packs to a twentieth of its size in about 5 ms, and the engine reads the very same pixels.
const forOcr = (im: PageImage) => grayPng(im.gray, im.w, im.h, 1);

/** sure: each word also says how sure the reading of it was (lib/formDetect.ts weighs doubtful scraps). */
export async function ocrImages(images: PageImage[], o: { sure?: boolean } = {}): Promise<{ words: Word[]; confidence: number | null }> {
  const words: Word[] = [];
  const conf: number[] = [];
  for (const im of images) {
    let r = await ocr(forOcr(im)), used = im;
    // A landscape certificate scanned on a portrait page, or a page fed upside down, reads as noise. When a page reads
    // poorly, it is also read turned a quarter each way and upside down, and the clearest reading is kept (words are
    // still placed on the page as scanned).
    if (r.confidence < SIDEWAYS_BELOW) {
      for (const turn of [1, -1, 2] as const) {
        const t = quarterTurn(im, turn);
        const rt = await ocr(forOcr(t));
        if (rt.words.length && rt.confidence > r.confidence + SIDEWAYS_MARGIN) { r = rt; used = t; }
      }
    }
    if (r.words.length) conf.push(r.confidence);
    words.push(...placeWords(r.words, used.ctm, used.w, used.h, o.sure));
  }
  return { words, confidence: conf.length ? conf.reduce((a, b) => a + b, 0) / conf.length : null };
}

async function readPdf(data: Buffer, onPage?: (done: number, total: number) => void): Promise<DocText> {
  const pages: PageText[] = [];
  const conf: number[] = [];
  await eachPdfPage(data, async (p) => {
    onPage?.(p.n - 1, Math.min(p.total, MAX_PAGES));
    // A page with its own text keeps those words (for search); no text layer is added to it.
    if (p.pdfWords) { pages.push({ w: p.w, h: p.h, source: 'pdf', words: p.pdfWords }); return; }
    const r = await ocrImages(await p.images());
    if (r.confidence != null) conf.push(r.confidence);
    pages.push({ w: p.w, h: p.h, source: r.words.length ? 'ocr' : 'none', words: r.words });
  });
  return { pages, confidence: conf.length ? conf.reduce((a, b) => a + b, 0) / conf.length : null };
}

async function readImage(data: Buffer): Promise<DocText> {
  const r = await ocr(data);
  // Positions stay in image pixels (origin top-left turned to bottom-left); images get no text layer.
  const w = Math.max(1, ...r.words.map((o) => o.bbox.x1)), h = Math.max(1, ...r.words.map((o) => o.bbox.y1));
  const words = r.words.map((o) => ({ t: o.text.trim(), x: o.bbox.x0, y: h - o.bbox.y1, w: o.bbox.x1 - o.bbox.x0, h: o.bbox.y1 - o.bbox.y0 }));
  return { pages: [{ w, h, source: words.length ? 'ocr' : 'none', words }], confidence: words.length ? r.confidence : null };
}

/** All the text in a document, page by page. onPage, if given, hears before each PDF page is read (pages done, of how many). */
export function readText(data: Buffer, mime: string, onPage?: (done: number, total: number) => void): Promise<DocText> {
  return mime === 'application/pdf' ? readPdf(data, onPage) : readImage(data);
}

export const plainText = (t: DocText) => t.pages.map((p) => p.words.map((w) => w.t).join(' ')).join('\n');

// ---------- Searchable PDF ----------
/** The PDF with an invisible text layer on the pages that were read by OCR. Unchanged if there are none. */
export async function withTextLayer(pdf: Buffer, text: DocText): Promise<Buffer> {
  if (!text.pages.some((p) => p.source === 'ocr')) return pdf;
  let doc: PDFDocument;
  try { doc = await PDFDocument.load(pdf, { updateMetadata: false }); } catch { return pdf; }
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const can = new Set(font.getCharacterSet());
  const pages = doc.getPages();
  text.pages.forEach((pt, i) => {
    const page = pages[i];
    if (!page || pt.source !== 'ocr' || !pt.words.length) return;
    // Wrap the page's own drawing in q/Q so the words land in plain page coordinates whatever it leaves behind.
    const ctx = doc.context;
    page.node.wrapContentStreams(ctx.register(ctx.contentStream([pushGraphicsState()])), ctx.register(ctx.contentStream([popGraphicsState()])));
    const fontName: PDFName = page.node.newFontDictionary('PbOcr', font.ref);
    const ops: PDFOperator[] = [];
    for (const w of pt.words) {
      const t = [...w.t].map((c) => (can.has(c.codePointAt(0)!) ? c : '?')).join('');
      if (!t || w.h <= 0 || w.w <= 0) continue;
      const size = w.h;
      const natural = font.widthOfTextAtSize(t, size) || 1;
      ops.push(beginText(), setFontAndSize(fontName, size), setTextRenderingMode(TextRenderingMode.Invisible),
        PDFOperator.of('Tz' as any, [PDFNumber.of(Math.round((100 * w.w) / natural))]),
        setTextMatrix(1, 0, 0, 1, w.x, w.y + size * 0.2), showText(font.encodeText(t)), endText());
    }
    page.pushOperators(...ops);
  });
  return Buffer.from(await doc.save({ useObjectStreams: false }));
}

// ---------- Search index ----------
const indexKeys = new WeakMap<Buffer, Buffer>();
const indexKey = (key: Buffer) => {
  let k = indexKeys.get(key);
  if (!k) { k = Buffer.from(crypto.hkdfSync('sha256', key, Buffer.alloc(0), 'pilot-binder document search index v1', 32)); indexKeys.set(key, k); }
  return k;
};
/** Lower case, accents removed, split on anything that is not a letter or digit; one- letter words are skipped. */
export function wordsOf(s: string): string[] {
  return s.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 2 && w.length <= 40);
}
export const token = (key: Buffer, word: string) => crypto.createHmac('sha256', indexKey(key)).update(word).digest().subarray(0, 12);

const pack = (key: Buffer, t: DocText) => encryptBuffer(key, zlib.gzipSync(JSON.stringify(t))).toString('base64');
export const unpack = (key: Buffer, enc: string): DocText => JSON.parse(zlib.gunzipSync(decryptBuffer(key, Buffer.from(enc, 'base64'))).toString('utf8'));

/** Saves a document's text and rebuilds its index entries. */
export function saveText(db: DB, key: Buffer, documentId: number, t: DocText) {
  const words = t.pages.reduce((n, p) => n + p.words.length, 0);
  const kinds = new Set(t.pages.filter((p) => p.words.length).map((p) => p.source));
  const source = kinds.size === 0 ? null : kinds.size > 1 ? 'mixed' : [...kinds][0];
  const tokens = new Set<string>();
  for (const p of t.pages) for (const w of p.words) for (const x of wordsOf(w.t)) tokens.add(x);
  db.transaction(() => {
    db.prepare(`INSERT INTO document_text (document_id, state, source, pages, words, confidence, layer_enc, updated_at, last_error)
      VALUES (?,?,?,?,?,?,?,?, NULL) ON CONFLICT(document_id) DO UPDATE SET state = excluded.state, source = excluded.source, pages = excluded.pages,
      words = excluded.words, confidence = excluded.confidence, layer_enc = excluded.layer_enc, updated_at = excluded.updated_at, last_error = NULL`)
      .run(documentId, words ? 'done' : 'no_text', source, t.pages.length, words, t.confidence == null ? null : Math.round(t.confidence), words ? pack(key, t) : null, nowIso());
    db.prepare('DELETE FROM document_words WHERE document_id = ?').run(documentId);
    const ins = db.prepare('INSERT OR IGNORE INTO document_words (token, document_id) VALUES (?, ?)');
    for (const w of tokens) ins.run(token(key, w), documentId);
  })();
}

/** The stored text of a document, or null if none was found (or it has not been read yet). */
export function loadText(db: DB, key: Buffer, documentId: number): DocText | null {
  const r = db.prepare("SELECT layer_enc FROM document_text WHERE document_id = ? AND state = 'done'").get(documentId) as { layer_enc: string | null } | undefined;
  return r?.layer_enc ? unpack(key, r.layer_enc) : null;
}

/** Document ids that contain every word of the query (at most 8 words are used). */
export function searchDocuments(db: DB, key: Buffer, query: string, limit = 200): number[] {
  const ws = [...new Set(wordsOf(query))].slice(0, 8);
  if (!ws.length) return [];
  const toks = ws.map((w) => token(key, w));
  return (db.prepare(`SELECT document_id FROM document_words WHERE token IN (${toks.map(() => '?').join(',')})
    GROUP BY document_id HAVING COUNT(*) = ? ORDER BY document_id DESC LIMIT ?`).all(...toks, toks.length, limit) as { document_id: number }[]).map((r) => r.document_id);
}

/** A short piece of the text around the first query word, for search results. */
export function snippet(t: DocText, query: string, around = 70): string {
  const text = plainText(t).replace(/\s+/g, ' ');
  const lower = text.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase();
  const first = wordsOf(query).map((w) => lower.indexOf(w)).filter((i) => i >= 0).sort((a, b) => a - b)[0] ?? 0;
  const start = Math.max(0, first - around), end = Math.min(text.length, first + around);
  return `${start > 0 ? '…' : ''}${text.slice(start, end).trim()}${end < text.length ? '…' : ''}`;
}

/** After a master-key change: re-encrypts every stored text and rebuilds the whole index with the new key. */
export function reindexAll(db: DB, oldKey: Buffer, newKey: Buffer) {
  const rows = db.prepare("SELECT document_id, layer_enc FROM document_text WHERE layer_enc IS NOT NULL").all() as { document_id: number; layer_enc: string }[];
  let n = 0;
  for (const r of rows) {
    let t: DocText;
    try { t = unpack(newKey, r.layer_enc); } catch { t = unpack(oldKey, r.layer_enc); }
    saveText(db, newKey, r.document_id, t);
    n++;
  }
  return n;
}

// ---------- Background worker ----------
export interface TextWorker { kick(): void; stop(): Promise<void>; runOnce(): Promise<boolean> }

/** Reads pending documents one at a time. kick() after an upload; it also looks every minute. */
export function startTextWorker(deps: { db: DB; key: Buffer; read: (id: number) => Promise<{ data: Buffer; mime: string } | null>; log?: { info: (o: any, m?: string) => void; warn: (o: any, m?: string) => void; error: (o: any, m?: string) => void }; idleMs?: number; autostart?: boolean }): TextWorker {
  const { db, key } = deps;
  let stopped = false;
  let busy: Promise<unknown> | null = null;
  let timer: NodeJS.Timeout | null = null;

  /** Processes the next pending document. Returns false when there was none. */
  async function runOnce(): Promise<boolean> {
    const next = db.prepare("SELECT t.document_id AS id FROM document_text t JOIN documents d ON d.id = t.document_id WHERE t.state = 'pending' ORDER BY t.attempts, t.document_id LIMIT 1").get() as { id: number } | undefined;
    if (!next) return false;
    try {
      const doc = await deps.read(next.id);
      if (!doc) { db.prepare("UPDATE document_text SET state = 'failed', last_error = 'document not found', updated_at = ? WHERE document_id = ?").run(nowIso(), next.id); return true; }
      const t = await offthread('readText', doc.data, doc.mime); // off the main thread (lib/offthread.ts)
      saveText(db, key, next.id, t);
      deps.log?.info({ documentId: next.id, pages: t.pages.length, words: t.pages.reduce((n, p) => n + p.words.length, 0) }, 'document text read');
    } catch (e) {
      const msg = String((e as Error).message ?? e).slice(0, 500);
      db.prepare(`UPDATE document_text SET attempts = attempts + 1, last_error = ?, updated_at = ?,
        state = CASE WHEN attempts + 1 >= ? THEN 'failed' ELSE 'pending' END WHERE document_id = ?`).run(msg, nowIso(), MAX_ATTEMPTS, next.id);
      // A warning, not a server error: the document is kept and filed as sent; only its searchable text is missing
      // (a damaged or unreadable picture, say). It is tried again up to MAX_ATTEMPTS times.
      deps.log?.warn({ documentId: next.id, err: msg }, 'reading document text failed');
    }
    return true;
  }

  async function drain() {
    while (!stopped && (await runOnce())) await new Promise((r) => setImmediate(r)); // let requests in between documents
  }
  function kick() {
    if (stopped || busy) return;
    busy = drain().finally(() => { busy = null; });
  }
  if (deps.autostart !== false) {
    timer = setInterval(kick, deps.idleMs ?? 60_000);
    timer.unref();
    kick();
  }
  return {
    kick, runOnce,
    async stop() { stopped = true; if (timer) clearInterval(timer); await busy; await closeOcr(); },
  };
}
