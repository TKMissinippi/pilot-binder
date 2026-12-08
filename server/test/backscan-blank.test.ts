// Blank backs from a real binder are not clean: a staple (or the holes a removed one leaves) near a corner, punched
// holes, the shadow of the page edge, dust. They are still blank backs. A signature, a note or a stamp is not.
import { describe, it, expect, afterAll } from 'vitest';
import { PDFDocument } from 'pdf-lib';
import { closeOcr, eachPdfPage } from '../src/lib/doctext.js';
import { looksBlank, realWords, readPage, inMarkZone } from '../src/lib/backscan.js';
import { grayPng } from '../src/lib/png.js';

afterAll(async () => { await closeOcr(); });

// A letter page scanned at 300 dpi, greyscale.
const W = 2550, H = 3300;
const paper = () => { const g = Buffer.alloc(W * H, 246); for (let i = 0; i < g.length; i += 131) g[i] = 225; return g; };
const dot = (g: Buffer, cx: number, cy: number, r: number, v = 25) => {
  for (let y = cy - r; y <= cy + r; y++) for (let x = cx - r; x <= cx + r; x++) if ((x - cx) ** 2 + (y - cy) ** 2 <= r * r) g[y * W + x] = v;
};
const ring = (g: Buffer, cx: number, cy: number, r: number, t: number) => {
  for (let y = cy - r; y <= cy + r; y++) for (let x = cx - r; x <= cx + r; x++) { const d = Math.hypot(x - cx, y - cy); if (d <= r && d >= r - t) g[y * W + x] = 30; }
};
/** A staple, seen from the front (a bar) or the back (two bent legs), at an angle, with the dents round it. */
function staple(g: Buffer, cx: number, cy: number, back = false) {
  const len = 150, th = 9;
  for (let s = -len / 2; s <= len / 2; s++) {
    if (back && Math.abs(s) < len / 2 - 30) continue; // from the back only the legs show
    const x = Math.round(cx + s * Math.SQRT1_2), y = Math.round(cy - s * Math.SQRT1_2);
    for (let d = -th / 2; d <= th / 2; d++) g[(y + Math.round(d)) * W + x + Math.round(d)] = 35;
  }
  dot(g, cx - 60, cy + 60, 7); dot(g, cx + 60, cy - 60, 7);
}
/** Staple holes left after the staple was pulled out: two small holes and a torn bit. */
function pulledStaple(g: Buffer, cx: number, cy: number) {
  dot(g, cx - 55, cy + 55, 6); dot(g, cx + 55, cy - 55, 6);
  for (let k = 0; k < 40; k++) g[(cy + 70 + (k % 4)) * W + cx - 75 + k] = 60;
}
const threeHoles = (g: Buffer, x: number) => { for (const cy of [500, 1650, 2800]) dot(g, x, cy, 37, 15); };
function edgeShadow(g: Buffer) {
  for (let y = 0; y < H; y++) g.fill(40, y * W, y * W + 18);            // left edge of the scan
  for (let y = 0; y < 14; y++) g.fill(60, y * W, y * W + W);            // top edge
}
function dust(g: Buffer) { let r = 7; for (let k = 0; k < 120; k++) { r = (r * 1103515245 + 12345) % 2 ** 31; const i = r % (W * H); g[i] = 30; g[i + 1] = 30; } }
const blank = (g: Buffer) => looksBlank({ gray: g, w: W, h: H });

describe('blank backs from a binder', () => {
  it('a staple at the top left, as on the front of a back page, is ignored', () => {
    const g = paper(); staple(g, 230, 220); expect(blank(g)).toBe(true);
  });
  it('a staple seen from the back, at the top right, is ignored (and at the bottom, fed upside down)', () => {
    const a = paper(); staple(a, W - 230, 220, true); expect(blank(a)).toBe(true);
    const b = paper(); staple(b, W - 230, H - 220); expect(blank(b)).toBe(true);
  });
  it('the holes of a pulled staple, punched holes at the side or top, the scan\'s edge shadow and dust are ignored', () => {
    const g = paper();
    pulledStaple(g, 240, 230);
    threeHoles(g, 150);
    dot(g, 900, 140, 37, 15); dot(g, 1650, 140, 37, 15);                 // two-hole punch along the top
    edgeShadow(g); dust(g);
    expect(blank(g)).toBe(true);
    // Staple holes in the back's other corner, a hole ring at the right side.
    const h = paper(); pulledStaple(h, W - 240, 230); ring(h, W - 150, 1650, 40, 6); expect(blank(h)).toBe(true);
  });
  it('keeps a page with a signature, a handwritten note or a stamp, even near a corner', () => {
    const sig = paper(); staple(sig, 230, 220);
    for (let y = 2400; y < 2405; y++) sig.fill(20, y * W + 900, y * W + 1500);
    expect(blank(sig)).toBe(false);
    const note = paper();
    for (let k = 0; k < 8; k++) for (let y = 1500 + k * 40; y < 1504 + k * 40; y++) note.fill(30, y * W + 700, y * W + 1100 + k * 30);
    expect(blank(note)).toBe(false);
    // An approval stamp in the top right corner: too big for a staple.
    const stamp = paper(); ring(stamp, W - 380, 340, 220, 14); for (let y = 300; y < 380; y++) stamp.fill(35, y * W + W - 520, y * W + W - 240);
    expect(blank(stamp)).toBe(false);
    // A short line of writing in the middle of the page.
    const line = paper(); for (let y = 1650; y < 1660; y++) line.fill(30, y * W + 1000, y * W + 1500);
    expect(blank(line)).toBe(false);
  });

  it('does not count stray marks OCR reads off a staple or a hole as writing', () => {
    const t = (words: { t: string; x: number; y: number }[]) => realWords({ w: 612, h: 792, words: words.map((w) => ({ ...w, w: 10, h: 10 })) });
    expect(t([{ t: '|', x: 400, y: 400 }, { t: "i'", x: 300, y: 300 }, { t: 'ii', x: 250, y: 500 }])).toBe(0);
    expect(t([{ t: 'Wiii', x: 40, y: 740 }])).toBe(0);                 // a "word" in the stapled corner
    expect(t([{ t: 'Signed', x: 300, y: 300 }])).toBe(1);
    expect(inMarkZone(0.05, 0.5)).toBe(true);
    expect(inMarkZone(0.5, 0.5)).toBe(false);
    expect(inMarkZone(0.9, 0.95)).toBe(true);
  });

  it('reads a scanned stapled blank back, with OCR, as blank', async () => {
    const g = paper(); staple(g, W - 230, 220, true); threeHoles(g, W - 150); edgeShadow(g); dust(g);
    const doc = await PDFDocument.create();
    const im = await doc.embedPng(grayPng(g, W, H));
    doc.addPage([612, 792]).drawImage(im, { x: 0, y: 0, width: 612, height: 792 });
    const kinds: string[] = [];
    await eachPdfPage(Buffer.from(await doc.save()), async (p) => { kinds.push((await readPage(p)).kind); });
    expect(kinds).toEqual(['blank']);
  }, 120_000);
});
