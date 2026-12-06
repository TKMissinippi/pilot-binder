// A made-up official check form in the style of a competency check record: a pilot and examiner header, Chief Pilot
// or Training Pilot tick boxes, a table of marks with comments, Passed and Failed tick boxes, a Valid to date, a
// signature box and the office's own boxes at the foot. Field names are as forms usually have them (row1_mark,
// Text58); there are no tooltips. Used to test filling in a form on the page itself.
import { PDFDocument, PDFString, StandardFonts } from 'pdf-lib';

export async function officialPdf(title = 'DEMO Competency Check Record') {
  const pdf = await PDFDocument.create();
  pdf.setTitle(title);
  const page = pdf.addPage([612, 792]);
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const form = pdf.getForm();
  const t = (s: string, x: number, y: number, size = 9, f = font) => page.drawText(s, { x, y, size, font: f });
  const text = (name: string, x: number, y: number, w: number, h = 14) => form.createTextField(name).addToPage(page, { x, y, width: w, height: h, font, borderWidth: 0 });
  const tick = (name: string, x: number, y: number) => form.createCheckBox(name).addToPage(page, { x, y, width: 10, height: 10 });
  t('DEMO AIRLINE - SAMPLE ONLY', 60, 750, 12, bold);
  t(title, 200, 730, 13, bold);
  t('Name of pilot', 60, 705); text('name_of_pilot', 60, 688, 200);
  t('Licence number', 280, 705); text('licence_number_1', 280, 688, 110);
  t('Check date (dd/mm/yy)', 410, 705); text('check_date', 410, 688, 100);
  t('Chief Pilot', 60, 668); tick('chief_pilot', 115, 667); t('or Designated Training Pilot', 135, 668); tick('designated_training_pilot', 260, 667);
  text('examiner_name', 60, 648, 200); t('Licence number', 280, 668); text('licence_number_2', 280, 648, 110);
  t('Aircraft type', 60, 625); text('aircraft_type', 130, 620, 120); t('Registration', 280, 625); text('registration', 345, 620, 100);
  t('Check details', 60, 590, 9, bold); t('Mark', 245, 590, 9, bold); t('Comments', 300, 590, 9, bold);
  ['Flight planning', 'Take-off', 'Steep turns'].forEach((s, i) => { const y = 572 - i * 16; t(`${i + 1}. ${s}`, 60, y + 3); text(`row${i + 1}_mark`, 245, y, 40, 13); text(`row${i + 1}_comments`, 300, y, 240, 13); });
  t('4.', 60, 527); text('Text58', 75, 524, 160, 13); text('row4_mark', 245, 524, 40, 13); text('row4_comments', 300, 524, 240, 13);
  // A taller row, as official forms have (a two-line item): its mark must print the same size as the others.
  t('5. Landings and approaches', 60, 514); text('row5_mark', 245, 496, 40, 28); text('row5_comments', 300, 496, 240, 28);
  t('Passed', 60, 480); tick('passed', 100, 479); t('Failed', 130, 480); tick('failed', 165, 479);
  t('Valid to', 60, 455); text('valid_to', 105, 450, 100);
  t('I certify that', 260, 480); text('certify_name', 325, 476, 180);
  t('Signature & date', 260, 445);
  const ref = pdf.context.register(pdf.context.obj({ FT: 'Sig', T: PDFString.of('Signature57'), Type: 'Annot', Subtype: 'Widget', Rect: [345, 430, 465, 455], F: 4, P: page.ref }));
  page.node.addAnnot(ref); form.acroForm.addField(ref);
  text('signature_date', 470, 435, 80);
  t('Record entered into training records. Initials', 60, 400); text('ptr_initials', 260, 396, 40); t('Dated', 310, 400); text('ptr_dated', 340, 396, 90);
  return Buffer.from(await pdf.save());
}
