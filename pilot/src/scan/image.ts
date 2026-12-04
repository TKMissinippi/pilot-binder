// Browser side of the scanner: decoding photos, running the page finder, straightening and making the PDF.
import { PDFDocument } from 'pdf-lib';
import { detectPage, enhance, insetQuad, outputSize, warp, type Quad } from './geometry';

export const MAX_PHOTO_SIDE = 2600; // big enough for small print, small enough for a phone's memory

export interface Photo { canvas: HTMLCanvasElement; w: number; h: number }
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

export function photoFromVideo(v: HTMLVideoElement): Photo {
  return toPhoto(v, v.videoWidth, v.videoHeight);
}

/** Looks for the page on a small copy of the photo and scales the corners back up. */
export function findPage(p: Photo): Quad {
  const k = Math.min(1, 360 / Math.max(p.w, p.h));
  const sw = Math.max(1, Math.round(p.w * k)), sh = Math.max(1, Math.round(p.h * k));
  const small = canvasOf(sw, sh);
  const c = ctx2d(small);
  c.drawImage(p.canvas, 0, 0, sw, sh);
  const q = detectPage(c.getImageData(0, 0, sw, sh).data, sw, sh);
  if (!q) return insetQuad(p.w, p.h);
  return q.map((pt) => ({ x: Math.min(p.w, pt.x / k), y: Math.min(p.h, pt.y / k) })) as Quad;
}

export function rotatePhoto(p: Photo): Photo {
  const c = canvasOf(p.h, p.w);
  const x = ctx2d(c);
  x.translate(p.h, 0); x.rotate(Math.PI / 2);
  x.drawImage(p.canvas, 0, 0);
  return { canvas: c, w: p.h, h: p.w };
}

const toBlob = (c: HTMLCanvasElement, q = 0.82) => new Promise<Blob>((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error('Could not save the page.'))), 'image/jpeg', q));

/** Straightens the chosen area into a flat page (optionally the clean black-and-white look) as a JPEG. */
export async function makePage(p: Photo, q: Quad, clean: boolean): Promise<Page> {
  const { w, h } = outputSize(q);
  const src = ctx2d(p.canvas).getImageData(0, 0, p.w, p.h).data;
  let px = warp(src, p.w, p.h, q, w, h);
  if (clean) px = enhance(px);
  const out = canvasOf(w, h);
  ctx2d(out).putImageData(new ImageData(px as unknown as Uint8ClampedArray<ArrayBuffer>, w, h), 0, 0);
  const blob = await toBlob(out, clean ? 0.78 : 0.82);
  return { id: Math.random().toString(36).slice(2), blob, url: URL.createObjectURL(blob), w, h };
}

/** All pages, in order, as one PDF. Each page keeps its shape, with the long side at 11 inches. */
export async function pagesToPdf(pages: Page[]): Promise<Blob> {
  const pdf = await PDFDocument.create();
  pdf.setProducer('Pilot Binder scanner'); pdf.setCreator('Pilot Binder');
  for (const pg of pages) {
    const img = await pdf.embedJpg(new Uint8Array(await pg.blob.arrayBuffer()));
    const k = 792 / Math.max(pg.w, pg.h);
    const page = pdf.addPage([pg.w * k, pg.h * k]);
    page.drawImage(img, { x: 0, y: 0, width: pg.w * k, height: pg.h * k });
  }
  const bytes = await pdf.save();
  return new Blob([bytes as unknown as ArrayBuffer], { type: 'application/pdf' });
}
