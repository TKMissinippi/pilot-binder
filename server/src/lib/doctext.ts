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
import path from 'node:path';
import { createRequire } from 'node:module';
import { PDFDocument, PDFName, PDFNumber, PDFOperator, StandardFonts, TextRenderingMode, beginText, endText, popGraphicsState, pushGraphicsState, setFontAndSize, setTextMatrix, setTextRenderingMode, showText } from 'pdf-lib';
import type { DB } from '../db/db.js';
import { nowIso } from '../db/db.js';
import { encryptBuffer, decryptBuffer } from '../security/crypto.js';
import { offthread } from './offthread.js';

export interface Word { t: string; x: number; y: number; w: number; h: number }   // page points, origin bottom-left
export interface PageText { w: number; h: number; source: 'pdf' | 'ocr' | 'none'; words: Word[] }
export interface DocText { pages: PageText[]; confidence: number | null }

export const MAX_PAGES = 400;
export const MAX_ATTEMPTS = 3;
const MIN_PDF_CHARS = 20;          // fewer than this on a page: treat it as a scan and read its images
const MIN_IMAGE_SHARE = 0.15;      // images smaller than this share of the page (logos, stamps) are not read
const MAX_OCR_PIXELS = 24_000_000; // larger page images are halved first (a 600 dpi page reads as well at 300)

// ---------- OCR engine (one tesseract.js worker, created on first use) ----------
const require = createRequire(import.meta.url);
type TWorker = { recognize: (img: Buffer, o?: object, out?: object) => Promise<any>; terminate: () => Promise<unknown> };
let workerP: Promise<TWorker> | null = null;
let queue: Promise<unknown> = Promise.resolve();

async function engine(): Promise<TWorker> {
  workerP ??= (async () => {
    const { createWorker, OEM } = await import('tesseract.js');
    const eng = require('@tesseract.js-data/eng') as { langPath: string };
    // langPath is a folder inside the app: the language data is read from disk, never downloaded.
    // errorHandler: a job the engine refuses (an image it cannot decode) still rejects that job's promise, and the
    // error is not also thrown from the worker's message handler, where nothing can catch it and the server stops.
    return createWorker('eng', OEM.LSTM_ONLY, { langPath: eng.langPath, gzip: true, cacheMethod: 'none', errorHandler: () => {} }) as Promise<TWorker>;
  })();
  try { return await workerP; } catch (e) { workerP = null; throw e; }
}
export async function closeOcr() {
  const w = workerP; workerP = null;
  if (w) await (await w).terminate().catch(() => {});
}

interface OcrWord { text: string; confidence: number; bbox: { x0: number; y0: number; x1: number; y1: number } }
/** Reads one image (any format Leptonica reads: JPEG, PNG, PNM). One at a time, in order. */
function ocr(img: Buffer): Promise<{ words: OcrWord[]; confidence: number }> {
  const run = queue.then(async () => {
    const w = await engine();
    const r = await w.recognize(img, {}, { blocks: true, text: false });
    const words: OcrWord[] = (r.data.blocks ?? []).flatMap((b: any) => b.paragraphs.flatMap((p: any) => p.lines.flatMap((l: any) => l.words)));
    return { words: words.filter((x) => x.text.trim() && x.confidence > 30), confidence: r.data.confidence as number };
  });
  queue = run.catch(() => {});
  return run;
}

// ---------- Page images from a PDF (pdf.js, no canvas) ----------
type Pdfjs = typeof import('pdfjs-dist/legacy/build/pdf.mjs');
// pdf.js decodes black-and-white scans (CCITT Group 4 and JBIG2, what most feeder scanners write in black-and-white
// mode) with its own WebAssembly decoders, read from this folder of the installed package. Without it those pages
// came out with no picture at all: no text, and a back-scan took them for blank backs.
// pdf.js insists on a trailing forward slash, and reads the files with fs, which takes forward slashes on Windows
// too. With path.sep (a backslash on Windows) every PDF failed to open on a Windows server.
const PDFJS_WASM = path.join(path.dirname(require.resolve('pdfjs-dist/package.json')), 'wasm').replaceAll('\\', '/') + '/';
let pdfjsP: Promise<Pdfjs> | null = null;
const pdfjs = () => (pdfjsP ??= import('pdfjs-dist/legacy/build/pdf.mjs'));
export type M = [number, number, number, number, number, number];
export const mul = (a: M, b: M): M => [a[0] * b[0] + a[2] * b[1], a[1] * b[0] + a[3] * b[1], a[0] * b[2] + a[2] * b[3], a[1] * b[2] + a[3] * b[3], a[0] * b[4] + a[2] * b[5] + a[4], a[1] * b[4] + a[3] * b[5] + a[5]];
export const apply = (m: M, u: number, v: number) => [m[0] * u + m[2] * v + m[4], m[1] * u + m[3] * v + m[5]];

/** A decoded pdf.js image as an 8-bit greyscale PNM (P5), which tesseract reads directly. Halved if very large. */
/** For an image with transparency (RGBA, as pdf.js gives an image with a /Mask or /SMask) also its alpha, 0 to 255. */
export function toPgm(img: { width: number; height: number; kind: number; data: Uint8Array | Uint8ClampedArray }): { pgm: Buffer; gray: Buffer; w: number; h: number; alpha?: Buffer } {
  const { width: W, height: H, kind, data } = img;
  const step = W * H > MAX_OCR_PIXELS ? 2 : 1;
  const w = Math.floor(W / step), h = Math.floor(H / step);
  const out = Buffer.alloc(w * h);
  let alpha: Buffer | undefined;
  if (kind === 3) {
    for (let i = 3; i < data.length; i += 4) if (data[i] !== 255) { alpha = Buffer.alloc(w * h); break; }
  }
  const rowBytes = Math.ceil(W / 8);
  const bpp = kind === 3 ? 4 : 3;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const sx = x * step, sy = y * step;
      let g: number;
      if (kind === 1) g = (data[sy * rowBytes + (sx >> 3)] >> (7 - (sx & 7))) & 1 ? 255 : 0; // pdf.js: 1 is white
      else { const o = (sy * W + sx) * bpp; g = (data[o] * 299 + data[o + 1] * 587 + data[o + 2] * 114) / 1000; if (alpha) alpha[y * w + x] = data[o + 3]; }
      out[y * w + x] = g;
    }
  }
  return { ...pgmOf(out, w, h), ...(alpha ? { alpha } : {}) };
}

const pgmOf = (gray: Buffer, w: number, h: number) => ({ pgm: Buffer.concat([Buffer.from(`P5\n${w} ${h}\n255\n`, 'latin1'), gray]), gray, w, h });

const MAX_PAGE_PX_PER_PT = 300 / 72; // a page put together from layers is drawn at most at 300 dpi

/**
 * One greyscale picture of the page, painted from its images in order, the way a PDF viewer shows it.
 * Copiers that save "compact" or "high compression" PDFs (mixed raster content) split each scanned page into layers:
 * a low-resolution background picture, and a sharp black-and-white layer of the text, stored as an ink-colour image
 * with the text shape as its mask. Each layer alone is not the page: the ink layer without its mask is a black
 * rectangle, and the background has had the text taken out. Thumbnails, OCR, QR codes and blank-page checks read the
 * page as one picture instead.
 */
export function compositePage(images: PageImage[]): PageImage {
  let bx0 = Infinity, by0 = Infinity, bx1 = -Infinity, by1 = -Infinity, ppt = 0;
  for (const im of images) {
    for (const [u, v] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
      const [x, y] = apply(im.ctm, u, v);
      bx0 = Math.min(bx0, x); by0 = Math.min(by0, y); bx1 = Math.max(bx1, x); by1 = Math.max(by1, y);
    }
    const sw = Math.hypot(im.ctm[0], im.ctm[1]), sh = Math.hypot(im.ctm[2], im.ctm[3]);
    if (sw > 0 && sh > 0) ppt = Math.max(ppt, im.w / sw, im.h / sh);
  }
  const bw = bx1 - bx0, bh = by1 - by0;
  ppt = Math.min(ppt || 1, MAX_PAGE_PX_PER_PT, Math.sqrt(MAX_OCR_PIXELS / Math.max(1, bw * bh)));
  const W = Math.max(1, Math.round(bw * ppt)), H = Math.max(1, Math.round(bh * ppt));
  const out = Buffer.alloc(W * H, 255);
  for (const im of images) {
    const [a, b, c, d, e, f] = im.ctm;
    const det = a * d - b * c;
    if (!det) continue;
    // Page point (x, y) to image unit square (u, v): the inverse of the image's transform.
    const ia = d / det, ib = -b / det, ic = -c / det, id = a / det;
    let ix0 = Infinity, iy0 = Infinity, ix1 = -Infinity, iy1 = -Infinity;
    for (const [u, v] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
      const [x, y] = apply(im.ctm, u, v);
      const px = (x - bx0) * ppt, py = (by1 - y) * ppt;
      ix0 = Math.min(ix0, px); iy0 = Math.min(iy0, py); ix1 = Math.max(ix1, px); iy1 = Math.max(iy1, py);
    }
    const X0 = Math.max(0, Math.floor(ix0)), X1 = Math.min(W, Math.ceil(ix1));
    const Y0 = Math.max(0, Math.floor(iy0)), Y1 = Math.min(H, Math.ceil(iy1));
    for (let py = Y0; py < Y1; py++) {
      const y = by1 - (py + 0.5) / ppt - f;
      for (let px = X0; px < X1; px++) {
        const x = bx0 + (px + 0.5) / ppt - e;
        const u = ia * x + ic * y, v = ib * x + id * y;
        if (u < 0 || u >= 1 || v <= 0 || v > 1) continue;
        const sx = Math.min(im.w - 1, Math.floor(u * im.w)), sy = Math.min(im.h - 1, Math.floor((1 - v) * im.h));
        const s = sy * im.w + sx, o = py * W + px;
        if (!im.alpha) out[o] = im.gray[s];
        else { const al = im.alpha[s]; if (al) out[o] = (im.gray[s] * al + out[o] * (255 - al) + 127) / 255; }
      }
    }
  }
  return { ...pgmOf(out, W, H), ctm: [bw, 0, 0, bh, bx0, by0] };
}

function getObj(page: any, id: string): Promise<any> {
  const store = id.startsWith('g_') ? page.commonObjs : page.objs;
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`image ${id} did not decode`)), 30_000);
    store.get(id, (v: any) => { clearTimeout(t); resolve(v); });
  });
}

/** Words of OCR'd image pixels mapped onto the page through the image's transform. */
function placeWords(words: OcrWord[], ctm: M, w: number, h: number): Word[] {
  return words.map((o) => {
    const [ax, ay] = apply(ctm, o.bbox.x0 / w, 1 - o.bbox.y1 / h);
    const [bx, by] = apply(ctm, o.bbox.x1 / w, 1 - o.bbox.y0 / h);
    return { t: o.text.trim(), x: Math.min(ax, bx), y: Math.min(ay, by), w: Math.abs(bx - ax), h: Math.abs(by - ay) };
  });
}

export interface PageImage { pgm: Buffer; gray: Buffer; w: number; h: number; ctm: M; alpha?: Buffer }
/** A page's decoded images, and how many large ones could not be decoded (a format pdf.js cannot read, or damage). */
export type PageImages = PageImage[] & { undecoded: number };
/** A straight drawn line, from (x0, y0) to (x1, y1) in page points; boxes are four of them. */
export interface Line { x0: number; y0: number; x1: number; y1: number }
export interface Shapes { lines: Line[] }
export interface PdfPage {
  n: number; total: number; w: number; h: number;
  /** The words of a page that has its own text (made on a computer), or null for a scanned page. */
  pdfWords: Word[] | null;
  /** Every word the page's own text has, however few (labels on a form; empty on a pure scan). */
  textWords: Word[];
  /** The page's straight lines and boxes drawn as vector graphics, in page points (form fields, lib/formDetect.ts). */
  shapes: () => Promise<Shapes>;
  /** The page's large images (scans), decoded to greyscale. Logos and stamps are left out. */
  images: () => Promise<PageImages>;
}

/** Calls fn for each page of a PDF in turn, from page `from`; fn returning false stops early. Returns the page count. */
export async function eachPdfPage(data: Buffer, fn: (p: PdfPage) => Promise<void | boolean>, o: { from?: number; maxPages?: number } = {}): Promise<number> {
  const lib = await pdfjs();
  const task = lib.getDocument({ data: new Uint8Array(data), isOffscreenCanvasSupported: false, isImageDecoderSupported: false, disableFontFace: true, useSystemFonts: false, verbosity: 0, wasmUrl: PDFJS_WASM } as any);
  const doc = await task.promise;
  try {
    const total = doc.numPages;
    for (let n = o.from ?? 1; n <= Math.min(total, o.maxPages ?? MAX_PAGES); n++) {
      const page = await doc.getPage(n);
      const [x0, y0, x1, y1] = page.view;
      const pw = x1 - x0, ph = y1 - y0;
      const tc = await page.getTextContent();
      const items = tc.items.filter((i: any) => typeof i.str === 'string') as { str: string; transform: number[]; width: number; height: number }[];
      const chars = items.reduce((s, i) => s + i.str.replace(/\s/g, '').length, 0);
      const textWords: Word[] = [];
      for (const it of items) {
        const len = it.str.length || 1;
        for (const m of it.str.matchAll(/\S+/g)) textWords.push({ t: m[0], x: it.transform[4] + (it.width * m.index!) / len, y: it.transform[5], w: (it.width * m[0].length) / len, h: it.height || Math.abs(it.transform[3]) });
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
        const FILLS = new Set([O.fill, O.eoFill, O.fillStroke, O.eoFillStroke, O.closeFillStroke, O.closeEOFillStroke]);
        for (let i = 0; i < ops.fnArray.length && lines.length < 20_000; i++) {
          const fn = ops.fnArray[i], args = ops.argsArray[i];
          if (fn === O.save) stack.push(ctm);
          else if (fn === O.restore) ctm = stack.pop() ?? ctm;
          else if (fn === O.transform) ctm = mul(ctm, args as M);
          else if (fn === O.constructPath && args[0] !== O.endPath) lines.push(...pathLines(args[1]?.[0], ctm, FILLS.has(args[0])));
        }
        return { lines };
      };
      const images = async () => {
        const ops = await opList();
        const O = lib.OPS;
        let ctm: M = [1, 0, 0, 1, 0, 0];
        const stack: M[] = [];
        const found: { id: string; ctm: M }[] = [];
        for (let i = 0; i < ops.fnArray.length; i++) {
          const fn = ops.fnArray[i], args = ops.argsArray[i];
          if (fn === O.save) stack.push(ctm);
          else if (fn === O.restore) ctm = stack.pop() ?? ctm;
          else if (fn === O.transform) ctm = mul(ctm, args as M);
          else if (fn === O.paintImageXObject) found.push({ id: args[0], ctm });
        }
        const out = Object.assign([] as PageImage[], { undecoded: 0 });
        for (const im of found) {
          const area = Math.abs(im.ctm[0] * im.ctm[3] - im.ctm[1] * im.ctm[2]);
          if (area < MIN_IMAGE_SHARE * pw * ph) continue;
          const obj = await getObj(page, im.id).catch(() => null);
          if (!obj?.data || ![1, 2, 3].includes(obj.kind)) { out.undecoded++; continue; }
          out.push({ ...toPgm(obj), ctm: im.ctm });
        }
        // Layered scans (and any see-through image) are read as the page they make together.
        if (out.length > 1 || out.some((i) => i.alpha)) return Object.assign([compositePage(out)], { undecoded: out.undecoded });
        return out;
      };
      const go = await fn({ n, total, w: pw, h: ph, pdfWords, textWords, shapes, images });
      page.cleanup();
      if (go === false) break;
    }
    return total;
  } finally {
    await task.destroy();
  }
}

/** The straight lines of one drawn path (pdf.js path data: 0 move, 1 line, 2 curve, 3 quadratic curve, 4 close).
 *  A filled shape counts only when it is a thin bar, which is how many forms draw their lines. */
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

/** The image turned a quarter clockwise (1) or anticlockwise (-1), with a transform that still places it on the page. */
export function quarterTurn(im: PageImage, turn: 1 | -1): PageImage {
  const { w, h, gray } = im;
  const out = Buffer.alloc(w * h);
  // New image: h wide, w tall.
  for (let y = 0; y < w; y++) for (let x = 0; x < h; x++) {
    out[y * h + x] = turn === 1 ? gray[(h - 1 - x) * w + y] : gray[x * w + (w - 1 - y)];
  }
  // Unit square of the turned image to the unit square of the original, then the original's transform.
  const r: M = turn === 1 ? [0, 1, -1, 0, 1, 0] : [0, -1, 1, 0, 0, 1];
  return { ...pgmOf(out, h, w), ctm: mul(im.ctm, r) };
}

export async function ocrImages(images: PageImage[]): Promise<{ words: Word[]; confidence: number | null }> {
  const words: Word[] = [];
  const conf: number[] = [];
  for (const im of images) {
    let r = await ocr(im.pgm), used = im;
    // A landscape certificate scanned on a portrait page reads as noise. When a page reads poorly, it is also read
    // turned a quarter each way, and the clearest reading is kept (words are still placed on the page as scanned).
    if (r.confidence < SIDEWAYS_BELOW) {
      for (const turn of [1, -1] as const) {
        const t = quarterTurn(im, turn);
        const rt = await ocr(t.pgm);
        if (rt.words.length && rt.confidence > r.confidence + SIDEWAYS_MARGIN) { r = rt; used = t; }
      }
    }
    if (r.words.length) conf.push(r.confidence);
    words.push(...placeWords(r.words, used.ctm, used.w, used.h));
  }
  return { words, confidence: conf.length ? conf.reduce((a, b) => a + b, 0) / conf.length : null };
}

async function readPdf(data: Buffer): Promise<DocText> {
  const pages: PageText[] = [];
  const conf: number[] = [];
  await eachPdfPage(data, async (p) => {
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

/** All the text in a document, page by page. */
export function readText(data: Buffer, mime: string): Promise<DocText> {
  return mime === 'application/pdf' ? readPdf(data) : readImage(data);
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
