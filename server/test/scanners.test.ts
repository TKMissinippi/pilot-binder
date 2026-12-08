// Scans from many kinds of scanner, copier and phone app: every page must be read the way a PDF viewer shows it.
// Each file in fixtures/scanners (made by make.py there, made-up content only) is a section separator sheet for
// pilot 7, section 3, a made-up medical certificate, then a document break sheet, stored in one way scanners write PDFs.
// The sheets are the printed ones (sheets.pdf, from make-sheets.ts); old-design-* use the sheets as printed before
// December 2026 (sheets-old.pdf), so sheets already on paper keep working. The ways of storing a page:
//   one picture per page in every common format (JPEG grey, colour, CMYK and with a colour profile; JPEG 2000;
//   uncompressed 1, 4, 8 and 16 bits; a palette; CCITT Group 4; JBIG2), 100 to 600 dpi;
//   layered "compact" copier pages (a background picture plus the text as a masked ink layer, a soft mask, or a
//   filled stencil); a page stored as strips; a page turned with /Rotate; a landscape certificate scanned sideways;
//   a page fed upside down; a crooked page; A4 and legal sizes in one scan; a phone scanner app's colour photo.
// For each: both separators are found from their QR codes, the certificate's words are read, and the preview is paper with
// ink on it (not black, not blank).
import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { closeOcr, eachPdfPage } from '../src/lib/doctext.js';
import { readPage, type ReadPage } from '../src/lib/backscan.js';

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'scanners');
const files = fs.readdirSync(dir).filter((f) => f.endsWith('.pdf') && !f.startsWith('sheets')).sort();

/** The pixels of a greyscale PNG made by grayPng (8-bit grey, no filters). */
function pixels(png: Buffer) {
  const w = png.readUInt32BE(16), h = png.readUInt32BE(20);
  const chunks: Buffer[] = [];
  for (let o = 8; o < png.length;) { const len = png.readUInt32BE(o); if (png.toString('latin1', o + 4, o + 8) === 'IDAT') chunks.push(png.subarray(o + 8, o + 8 + len)); o += 12 + len; }
  const raw = zlib.inflateSync(Buffer.concat(chunks)), g = Buffer.alloc(w * h);
  for (let y = 0; y < h; y++) raw.copy(g, y * w, y * (w + 1) + 1, y * (w + 1) + 1 + w);
  return { w, h, g };
}
function looksLikePaper(png: Buffer | null | undefined) {
  expect(png).toBeTruthy();
  const { g } = pixels(png!);
  let sum = 0, dark = 0;
  for (const v of g) { sum += v; if (v < 100) dark++; }
  expect(sum / g.length).toBeGreaterThan(150);         // mostly paper: not a black rectangle or streaks
  expect(dark / g.length).toBeGreaterThan(0.002);      // with ink on it: not blank
  expect(dark / g.length).toBeLessThan(0.4);
}

afterAll(() => closeOcr());

describe('scans from many kinds of scanner and copier', () => {
  it('has the whole set', () => {
    expect(files.filter((f) => !f.startsWith('old-design-')).length).toBeGreaterThanOrEqual(26);
    expect(files.filter((f) => f.startsWith('old-design-')).length).toBeGreaterThanOrEqual(5);
  });

  it.each(files)('%s', async (f) => {
    const read: ReadPage[] = [];
    const pictures: number[] = [];
    await eachPdfPage(fs.readFileSync(path.join(dir, f)), async (p) => {
      const imgs = await p.images();
      pictures.push(imgs.length);
      expect(imgs.undecoded).toBe(0);
      read.push(await readPage(p));
    });
    expect(read).toHaveLength(3);
    expect(pictures).toEqual([1, 1, 1]); // each page read as one picture of the page
    expect(read[0].kind).toBe('section');
    expect(read[0].kind === 'section' && read[0].sep).toMatchObject({ pilotId: 7, sectionId: 3 });
    looksLikePaper(read[0].thumb);
    expect(read[1].kind).toBe('content');
    const words = read[1].kind === 'content' ? read[1].text.words.map((w) => w.t.toLowerCase()).join(' ') : '';
    for (const w of ['medical', 'certificate', '123456', '2027-03-31']) expect(words).toContain(w);
    looksLikePaper(read[1].thumb);
    expect(read[2].kind).toBe('break');
    looksLikePaper(read[2].thumb);
  }, 90_000);
});
