// A made-up blank check form with no fillable fields, the way many are printed: lines to write on, a framed
// comments box, a table of manoeuvres with Pass / Fail tick columns, tick boxes, typed underscores, signature
// lines with their label underneath, and a rule across the page between sections. Every name is invented.
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';

export async function flatFormPdf() {
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([612, 792]);
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const ink = rgb(0, 0, 0);
  const text = (t: string, x: number, y: number, size = 10, f = font) => page.drawText(t, { x, y, size, font: f, color: ink });
  const line = (x0: number, y0: number, x1: number, y1: number, t = 0.8) => page.drawLine({ start: { x: x0, y: y0 }, end: { x: x1, y: y1 }, thickness: t, color: ink });
  const box = (x: number, y: number, w: number, h: number) => page.drawRectangle({ x, y, width: w, height: h, borderWidth: 0.8, borderColor: ink });

  text('DEMO AIR - LINE CHECK (SAMPLE, NOT A REAL FORM)', 60, 740, 14, bold);
  // A rule across the page under the title: not a field.
  line(40, 730, 572, 730, 1.5);
  // Lines to write on, with the label before them.
  text('Candidate name', 60, 700); line(160, 698, 360, 698);
  text('Licence number', 380, 700); line(460, 698, 560, 698);
  text('Aircraft registration', 60, 672); line(170, 670, 300, 670);
  // Typed underscores.
  text('Date: ________________', 380, 672);
  // Tick boxes with their words to the right.
  box(60, 640, 10, 10); text('Day', 75, 641);
  box(120, 640, 10, 10); text('Night', 135, 641);
  // A table: Manoeuvre | Pass | Fail | Remarks; the first column holds the names, the rest is blank.
  const cols = [60, 260, 300, 340, 552];
  const rows = [610, 590, 570, 550, 530];
  for (const y of rows) line(cols[0], y, cols[cols.length - 1], y);
  for (const x of cols) line(x, rows[rows.length - 1], x, rows[0]);
  text('Manoeuvre', 64, 596, 10, bold); text('Pass', 264, 596, 9, bold); text('Fail', 304, 596, 9, bold); text('Remarks', 344, 596, 10, bold);
  ['Taxi and take-off', 'Climb and cruise', 'Approach and landing'].forEach((m, i) => text(m, 64, rows[i + 2] + 6));
  // A framed box with its label in the top-left corner.
  box(60, 400, 492, 100); text('Examiner comments', 64, 488, 9);
  // Signature lines with the label underneath.
  line(60, 330, 260, 330); text('Examiner signature', 60, 318, 9);
  line(340, 330, 540, 330); text('Candidate signature', 340, 318, 9);
  return Buffer.from(await pdf.save());
}
