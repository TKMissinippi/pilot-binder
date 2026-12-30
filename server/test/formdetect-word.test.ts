// Finding the answer boxes on blank forms the way Word and Acrobat save them (December 2026, checked against the
// company's twelve training forms with their boxes taken off): fillable fields already on the page, tick boxes
// printed as little pictures of a square, a line captioned "Signature and Date", a framed row of captions with
// room after each, short blanks in a sentence and a blocked-out grey cell. Every form and name here is made up.
import { describe, it, expect } from 'vitest';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { detectFields } from '../src/lib/formDetect.js';
import { grayPng } from '../src/lib/png.js';

/** A 20 by 24 dot picture of an empty square with a margin round it, as Word saves a "☐" from some fonts. */
function squarePicture() {
  const w = 20, h = 24, g = new Uint8Array(w * h).fill(255);
  for (let y = 4; y < 20; y++) for (let x = 3; x < 17; x++) if (y < 6 || y > 17 || x < 5 || x > 14) g[y * w + x] = 0;
  return grayPng(g, w, h);
}

async function wordForm(o: { fillable?: boolean } = {}) {
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([612, 792]);
  const font = await pdf.embedFont(StandardFonts.TimesRoman);
  const ink = rgb(0, 0, 0);
  const text = (t: string, x: number, y: number, size = 11) => page.drawText(t, { x, y, size, font, color: ink });
  const line = (x0: number, y0: number, x1: number, y1: number) => page.drawLine({ start: { x: x0, y: y0 }, end: { x: x1, y: y1 }, thickness: 0.8, color: ink });
  text('DEMO AIR - TRAINING RECORD (SAMPLE, NOT A REAL FORM)', 60, 740, 14);
  // A framed row: two captions, each with room after it.
  line(60, 700, 552, 700); line(60, 676, 552, 676); line(60, 676, 60, 700); line(552, 676, 552, 700);
  text("Pilot's Name:", 64, 684); text('Licence #', 330, 684);
  // Tick boxes printed as pictures, the word after each.
  const sq = await pdf.embedPng(squarePicture());
  ['Navaids', 'GPS', 'Circling'].forEach((t, i) => { page.drawImage(sq, { x: 70 + i * 90, y: 640, width: 6, height: 7.2 }); text(t, 80 + i * 90, 641); });
  // A line for a signature and a date, captioned underneath.
  line(336, 560, 540, 560); text("Training Pilot's Signature and Date", 350, 548, 9);
  // A short blank in the middle of a sentence.
  text('Sectors flown as PF', 60, 600); line(152, 599, 174, 599); text('as PNF', 178, 600); line(214, 599, 236, 599); text('today.', 240, 600);
  // A table row: a blocked-out (grey) cell is not a box; the cell after the second caption is.
  for (const x of [60, 160, 260, 360, 460]) line(x, 500, x, 520);
  line(60, 500, 460, 500); line(60, 520, 460, 520);
  page.drawRectangle({ x: 161, y: 501, width: 98, height: 18, color: rgb(0.85, 0.85, 0.85) });
  text('Fuel', 64, 506); text('Oil', 264, 506);
  if (o.fillable) {
    // Fillable fields put over the page by a PDF editor: not the form's own drawing.
    const form = pdf.getForm();
    form.createTextField('name').addToPage(page, { x: 140, y: 678, width: 180, height: 20, borderWidth: 1, borderColor: ink });
    form.createCheckBox('navaids').addToPage(page, { x: 68, y: 638, width: 11, height: 11, borderWidth: 1, borderColor: ink });
  }
  return Buffer.from(await pdf.save());
}

describe('finding the answer boxes on forms saved from Word', () => {
  it('reads tick boxes printed as pictures, splits "Signature and Date", and finds the room after each caption', async () => {
    const r = await detectFields(await wordForm());
    const by = (l: string) => r.fields.find((f) => f.label === l);
    // Each picture of a square is a tick box, named after the word beside it, with room to tick.
    for (const [i, t] of ['Navaids', 'GPS', 'Circling'].entries()) {
      const f = by(t)!;
      expect(f, t).toBeTruthy();
      expect(f.type).toBe('checkbox');
      expect(Math.abs(f.place.x + f.place.w / 2 - (70 + i * 90 + 3))).toBeLessThan(1.5);
      expect(f.place.w).toBeGreaterThanOrEqual(7.5);
    }
    // One line, two answers: the signature, then the date at its far end.
    const sig = r.fields.find((f) => f.type === 'signature')!, date = r.fields.find((f) => f.type === 'date')!;
    expect(sig.label).toBe("Training Pilot's signature");
    expect(date.label).toBe("Training Pilot's date");
    expect(sig.place.x).toBeCloseTo(336, 0);
    expect(sig.place.x + sig.place.w).toBeLessThan(date.place.x);
    expect(date.place.x + date.place.w).toBeCloseTo(550, 0);
    // The short blanks between words, and the table row: the grey cell is left out.
    expect(r.fields.filter((f) => Math.abs(f.place.y - 599.5) < 1).map((f) => Math.round(f.place.x))).toEqual([152, 214]);
    expect(r.fields.some((f) => f.place.x > 155 && f.place.x < 165 && f.place.y > 495 && f.place.y < 505)).toBe(false);
    expect(r.fields.some((f) => f.place.x > 355 && f.place.x < 365 && f.place.y > 495 && f.place.y < 505)).toBe(true);
    // The framed row: the room after "Pilot's Name:" up to "Licence #", and after that to the frame.
    const name = by("Pilot's Name")!, lic = by('Licence #')!;
    expect(name.place).toMatchObject({ y: 676.5, h: 23 });
    expect(name.place.x).toBeGreaterThan(110); expect(name.place.x + name.place.w).toBeLessThan(330);
    expect(lic.place.x).toBeGreaterThan(370); expect(lic.place.x + lic.place.w).toBeGreaterThan(545);
  });

  it('leaves out fillable fields already on the page, which used to come back as boxes in its corner', async () => {
    const plain = await detectFields(await wordForm());
    const filled = await detectFields(await wordForm({ fillable: true }));
    expect(filled.fields.some((f) => f.place.x < 40 && f.place.y < 40)).toBe(false);
    expect(filled.fields.map((f) => [f.label, f.type, f.place])).toEqual(plain.fields.map((f) => [f.label, f.type, f.place]));
  });
});
