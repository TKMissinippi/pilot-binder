// A made-up blank check form with fillable fields, the way authorities and training providers publish theirs:
// text fields with tooltips, a multi-line comments box, a checkbox, a Pass/Fail radio group, a drop-down, two
// signature boxes, and the usual scripts (a document script, an open action and a field format script).
import { PDFDocument, PDFName, PDFString, StandardFonts, rgb } from 'pdf-lib';

export async function fillablePdf(o: { title?: string; extraField?: boolean; noScripts?: boolean } = {}) {
  const pdf = await PDFDocument.create();
  pdf.setTitle(o.title ?? 'DEMO PPC Form');
  const page = pdf.addPage([612, 792]);
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  page.drawText('DEMO AVIATION AUTHORITY - SAMPLE ONLY', { x: 60, y: 740, size: 14, font: bold });
  page.drawText('Pilot Proficiency Check (made-up form for testing)', { x: 60, y: 720, size: 11, font });
  const form = pdf.getForm();
  const label = (t: string, y: number) => page.drawText(t, { x: 60, y: y + 6, size: 10, font, color: rgb(0.1, 0.1, 0.1) });
  const text = (name: string, tip: string, y: number, o2: { multiline?: boolean; h?: number } = {}) => {
    label(tip, y);
    const f = form.createTextField(name);
    if (o2.multiline) f.enableMultiline();
    f.addToPage(page, { x: 220, y, width: 320, height: o2.h ?? 20, font });
    f.acroField.dict.set(PDFName.of('TU'), PDFString.of(tip));
    return f;
  };
  text('cand_name', 'Candidate name', 680);
  text('licence_no', 'Licence number', 650);
  text('check_date', 'Date of check', 620);
  const ac = text('aircraft', 'Aircraft type and registration', 590);
  // A field format script, as Acrobat adds for dates and numbers.
  ac.acroField.dict.set(PDFName.of('AA'), pdf.context.obj({ K: pdf.context.obj({ S: 'JavaScript', JS: PDFString.of('AFSpecial_Keystroke(0);') }) }));
  label('Seat', 560);
  const seat = form.createDropdown('seat');
  seat.addOptions(['Left (PIC)', 'Right (SIC)']);
  seat.addToPage(page, { x: 220, y: 560, width: 160, height: 20, font });
  label('Briefing complete', 530);
  form.createCheckBox('briefing_ok').addToPage(page, { x: 220, y: 530, width: 14, height: 14 });
  label('Result', 500);
  const result = form.createRadioGroup('overall_result');
  result.addOptionToPage('Pass', page, { x: 220, y: 500, width: 14, height: 14 });
  result.addOptionToPage('Fail', page, { x: 300, y: 500, width: 14, height: 14 });
  text('comments', 'Examiner comments', 400, { multiline: true, h: 80 });
  if (o.extraField) text('route', 'Route flown', 370);
  // Signature boxes (pdf-lib cannot make these through its form API, so they are built by hand, as Acrobat does).
  const sig = (name: string, tip: string, x: number) => {
    page.drawText(tip, { x, y: 300, size: 9, font });
    const ref = pdf.context.register(pdf.context.obj({
      FT: 'Sig', T: PDFString.of(name), TU: PDFString.of(tip), Type: 'Annot', Subtype: 'Widget',
      Rect: [x, 220, x + 220, 290], F: 4, P: page.ref,
    }));
    page.node.addAnnot(ref);
    form.acroForm.addField(ref);
  };
  sig('sig_examiner', 'Examiner signature', 60);
  sig('sig_candidate', 'Candidate signature', 330);
  if (!o.noScripts) {
    pdf.catalog.set(PDFName.of('OpenAction'), pdf.context.obj({ S: 'JavaScript', JS: PDFString.of('app.alert("hello");') }));
    pdf.catalog.set(PDFName.of('Names'), pdf.context.obj({ JavaScript: pdf.context.obj({ Names: [PDFString.of('init'), pdf.context.obj({ S: 'JavaScript', JS: PDFString.of('var x = 1;') })] }) }));
  }
  return Buffer.from(await pdf.save());
}
