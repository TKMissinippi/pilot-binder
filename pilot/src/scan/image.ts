// Browser side of the scanner: decoding photos, running the page finder, straightening and making the PDF.
import { enhance, insetQuad, outputSize, warp, type Quad } from './geometry';
import { detectDocument, refineQuad } from './detect';

export const MAX_PHOTO_SIDE = 2600; // big enough for small print, small enough for a phone's memory

/** hint: where the live camera saw the document, in this photo's pixels (used if the photo itself gives nothing). */
export interface Photo { canvas: HTMLCanvasElement; w: number; h: number; hint?: Quad | null }
export interface Page { id: string; blob: Blob; url: string; w: number; h: number }

const canvasOf = (w: number, h: number) => { const c = document.createElement('canvas'); c.width = w; c.height = h; return c; };
const ctx2d = (c: HTMLCanvasElement) => c.getContext('2d', { willReadFrequently: true })!;

/** Draws any image source into a canvas no larger than MAX_PHOTO_SIDE. */
export function toPhoto(src: CanvasImageSource, sw: number, sh: number): Photo {
  const k = Math.min(1, MAX_PHOTO_SIDE / Math.max(sw, sh));
  const w = Math.round(sw * k), h = Math.round(sh * k);
  const c = canvasOf(w, h);
  ctx2d(c).drawImage(src, 0, 0, w, h);
  return { canvas: c, w, h };
}

/** Decodes a picked file (JPEG/PNG/HEIC where the browser supports it), honouring the camera's rotation flag. */
export async function photoFromFile(file: Blob): Promise<Photo> {
  try {
    const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' } as ImageBitmapOptions);
    const p = toPhoto(bmp, bmp.width, bmp.height);
    bmp.close();
    return p;
  } catch {
    // Older Safari: fall back to an <img> element.
    const url = URL.createObjectURL(file);
    try {
      const img = new Image();
      img.src = url;
      await img.decode();
      return toPhoto(img, img.naturalWidth, img.naturalHeight);
    } catch {
      throw new Error('This picture could not be opened. Take a photo with the camera button instead.');
    } finally { URL.revokeObjectURL(url); }
  }
}

export function photoFromVideo(v: HTMLVideoElement, seen?: Quad | null): Photo {
  const p = toPhoto(v, v.videoWidth, v.videoHeight);
  const k = p.w / v.videoWidth;
  return { ...p, hint: seen ? (seen.map((pt) => ({ x: pt.x * k, y: pt.y * k })) as Quad) : null };
}

/** A copy of an image source no larger than `side` pixels on its long side, as RGBA pixels. */
function smallCopy(src: CanvasImageSource, w: number, h: number, side: number) {
  const k = Math.min(1, side / Math.max(w, h));
  const sw = Math.max(1, Math.round(w * k)), sh = Math.max(1, Math.round(h * k));
  const c = ctx2d(canvasOf(sw, sh));
  c.drawImage(src, 0, 0, sw, sh);
  return { data: c.getImageData(0, 0, sw, sh).data, w: sw, h: sh, k };
}

/** The document's corners in a photo: found on a small copy, then fitted again on a larger one. Null if not found. */
export function detectIn(p: Photo): Quad | null {
  const s = smallCopy(p.canvas, p.w, p.h, 400);
  const d = detectDocument(s.data, s.w, s.h);
  if (!d) return null;
  const m = smallCopy(p.canvas, p.w, p.h, 1200);
  const q = refineQuad(m.data, m.w, m.h, d.quad.map((pt) => ({ x: (pt.x * m.k) / s.k, y: (pt.y * m.k) / s.k })) as Quad, d.lighter);
  return q.map((pt) => ({ x: Math.min(p.w, pt.x / m.k), y: Math.min(p.h, pt.y / m.k) })) as Quad;
}

/** The corners to start from: the document if found (in the photo, else where the live camera saw it), else a
 *  default crop just inside the photo. */
export function findPage(p: Photo): { quad: Quad; found: boolean } {
  const q = detectIn(p) ?? p.hint ?? null;
  return q ? { quad: q, found: true } : { quad: insetQuad(p.w, p.h), found: false };
}

/** For the live camera: the document's corners in the video frame's pixels, from a quick small copy. */
export function detectInVideo(v: HTMLVideoElement): Quad | null {
  if (!v.videoWidth) return null;
  const s = smallCopy(v, v.videoWidth, v.videoHeight, 400);
  const d = detectDocument(s.data, s.w, s.h);
  return d ? (d.quad.map((pt) => ({ x: pt.x / s.k, y: pt.y / s.k })) as Quad) : null;
}

export function rotatePhoto(p: Photo): Photo {
  const c = canvasOf(p.h, p.w);
  const x = ctx2d(c);
  x.translate(p.h, 0); x.rotate(Math.PI / 2);
  x.drawImage(p.canvas, 0, 0);
  return { canvas: c, w: p.h, h: p.w };
}

const toBlob = (c: HTMLCanvasElement, q = 0.82) => new Promise<Blob>((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error('Could not save the page.'))), 'image/jpeg', q));

/** Straightens the chosen area into a flat page with white paper (black-and-white document look, or colour) as a JPEG. */
export async function makePage(p: Photo, q: Quad, clean: boolean): Promise<Page> {
  const { w, h } = outputSize(q);
  const src = ctx2d(p.canvas).getImageData(0, 0, p.w, p.h).data;
  let px = warp(src, p.w, p.h, q, w, h);
  px = enhance(px, w, h, clean ? 'document' : 'colour');
  const out = canvasOf(w, h);
  ctx2d(out).putImageData(new ImageData(px as unknown as Uint8ClampedArray<ArrayBuffer>, w, h), 0, 0);
  const blob = await toBlob(out, clean ? 0.78 : 0.82);
  return { id: Math.random().toString(36).slice(2), blob, url: URL.createObjectURL(blob), w, h };
}

// The PDF maker is more than half of the app's size and only the scanner's last step needs it, so it is fetched
// apart from the rest: when the scan screen opens (warmPdfMaker), ready well before Send.
const pdfLib = () => import('pdf-lib');
export const warmPdfMaker = () => { void pdfLib().catch(() => { /* fetched again when the PDF is made */ }); };

/** All pages, in order, as one PDF. Each page keeps its shape, with the long side at 11 inches. */
export async function pagesToPdf(pages: Page[]): Promise<Blob> {
  const { PDFDocument } = await pdfLib();
  const pdf = await PDFDocument.create();
  pdf.setProducer('PTR scanner'); pdf.setCreator('PTR');
  for (const pg of pages) {
    const img = await pdf.embedJpg(new Uint8Array(await pg.blob.arrayBuffer()));
    const k = 792 / Math.max(pg.w, pg.h);
    const page = pdf.addPage([pg.w * k, pg.h * k]);
    page.drawImage(img, { x: 0, y: 0, width: pg.w * k, height: pg.h * k });
  }
  const bytes = await pdf.save();
  return new Blob([bytes as unknown as ArrayBuffer], { type: 'application/pdf' });
}
