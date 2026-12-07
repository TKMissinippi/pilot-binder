// A made-up six-page training form of the kind that is long enough to matter: a grid of marks on every page (far
// more than 200 fillable boxes in all), radio buttons, tick boxes, a field shown on two pages, a page of
// instructions with nothing to fill in, signature boxes on the last page, and two boxes drawn on page 3 that the
// form's author forgot to make fillable. Every name is invented.
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';

export const BIG = { pages: 6, rows: 28, sessions: 5, instructionsPage: 4, forgottenPage: 2 };

export async function bigFormPdf(o: { fillable?: boolean } = {}) {
  const fillable = o.fillable !== false;
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const form = pdf.getForm();
  const ink = rgb(0, 0, 0);
  const marks = ['', '1', '2', '3', '4', 'B1', 'N/A'];
  let fields = 0;
  const pages = Array.from({ length: BIG.pages }, () => pdf.addPage([612, 792]));
  const name = fillable ? form.createTextField('trainee_name') : null;
  pages.forEach((page, p) => {
    const text = (t: string, x: number, y: number, size = 9, f = font) => page.drawText(t, { x, y, size, font: f, color: ink });
    const box = (x: number, y: number, w: number, h: number) => page.drawRectangle({ x, y, width: w, height: h, borderWidth: 0.7, borderColor: ink });
    text(`DEMO AIR - FLIGHT TRAINING FORM (SAMPLE)   Page ${p + 1} of ${BIG.pages}`, 40, 760, 11, bold);
    if (p === BIG.instructionsPage) {
      for (let i = 0; i < 20; i++) text(`${i + 1}. Instructions for the training pilot: grade every exercise flown in the session column.`, 50, 720 - i * 18);
      return;
    }
    if (p === 0 || p === BIG.pages - 1) {
      // The trainee's name: one field, shown on the first and the last page.
      text('Name', 44, 733); box(90, 728, 220, 16);
      if (name) { name.addToPage(page, { x: 90, y: 728, width: 220, height: 16, borderWidth: 0 }); fields++; }
    }
    if (p === 0) {
      ['PIC', 'SIC'].forEach((o2, i) => { box(340 + i * 50, 731, 9, 9); text(o2, 352 + i * 50, 732); });
      if (fillable) { const r = form.createRadioGroup('position'); ['PIC', 'SIC'].forEach((o2, i) => { r.addOptionToPage(o2, page, { x: 340 + i * 50, y: 731, width: 9, height: 9, borderWidth: 0 }); fields++; }); }
      box(460, 731, 9, 9); text('Night', 472, 732);
      if (fillable) { form.createCheckBox('night').addToPage(page, { x: 460, y: 731, width: 9, height: 9, borderWidth: 0 }); fields++; }
    }
    if (p === BIG.pages - 1) {
      // Signature boxes at the foot of the last page.
      box(60, 80, 200, 40); text('Training pilot signature', 60, 68);
      box(340, 80, 200, 40); text('Trainee signature', 340, 68);
      if (fillable) {
        // pdf-lib cannot create signature fields: text fields named as signatures are read as signature boxes.
        const a = form.createTextField('tp_signature'); a.addToPage(page, { x: 60, y: 80, width: 200, height: 40, borderWidth: 0 });
        const b = form.createTextField('trainee_signature'); b.addToPage(page, { x: 340, y: 80, width: 200, height: 40, borderWidth: 0 });
        fields += 2;
      }
    }
    // The grid: an exercise per row, a mark per session.
    const top = 700, rowH = 18, x0 = 40, labelW = 232, cellW = 60;
    text('Exercise', x0 + 4, top + 5, 9, bold); box(x0, top, labelW, rowH);
    for (let c = 0; c < BIG.sessions; c++) { box(x0 + labelW + c * cellW, top, cellW, rowH); text(`Session ${c + 1}`, x0 + labelW + c * cellW + 6, top + 5, 8, bold); }
    const rows = p === BIG.pages - 1 ? 20 : BIG.rows;
    for (let r = 0; r < rows; r++) {
      const y = top - (r + 1) * rowH;
      box(x0, y, labelW, rowH); text(`Exercise ${p + 1}.${r + 1}`, x0 + 4, y + 5);
      for (let c = 0; c < BIG.sessions; c++) {
        const x = x0 + labelW + c * cellW;
        box(x, y, cellW, rowH);
        // Two cells of page 3 were never made fillable.
        if (!fillable || (p === BIG.forgottenPage && r === 4 && c >= 3)) continue;
        const d = form.createDropdown(`p${p + 1}_r${r + 1}_s${c + 1}`); d.addOptions(marks);
        d.addToPage(page, { x: x + 1, y: y + 1, width: cellW - 2, height: rowH - 2, borderWidth: 0 }); fields++;
      }
    }
  });
  return { pdf: Buffer.from(await pdf.save()), fields };
}
