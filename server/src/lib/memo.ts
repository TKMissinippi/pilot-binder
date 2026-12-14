// Memos written in PTR (Document library, routes/reading.ts): typed on the page, then set as a one-or-more page PDF
// on the company's letterhead, so a memo is read, logged, watermarked and signed exactly like an uploaded PDF.
// The text the office typed is kept with the revision (reading_revisions.memo) so the next revision starts from it.
//
// The body is plain text with three light touches, the same ones the editor's preview shows:
//   a blank line starts a new paragraph; "# " starts a heading; "- " (or "* ", "• ") starts a bullet; **words** are bold.
import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFImage, type PDFPage } from 'pdf-lib';
import { fmt } from '../rules/dates.js';

export interface MemoInput { title: string; rev: string; to: string; from: string; date: string; body: string; company: string }

const PAGE = { w: 612, h: 792 }; // US Letter, as Canadian offices print
const M = 60;
const INK = rgb(0.1, 0.1, 0.12);
const GREY = rgb(0.4, 0.42, 0.47);
const BRAND = rgb(0.09, 0.27, 0.62);
const EXTRA = new Set('–—‘’“”•…€'.split(''));
/** Standard PDF fonts only carry Western European letters; anything else becomes "?" rather than failing. */
export const pdfSafe = (s: string) => s.normalize('NFC').split('').map((c) => (c.charCodeAt(0) < 256 && c.charCodeAt(0) >= 32) || EXTRA.has(c) ? c : c === '\t' ? ' ' : '?').join('');

type Word = { t: string; b: boolean };
export type Block = { kind: 'p' | 'h' | 'li'; words: Word[] };

/** Splits the typed body into headings, bullets and paragraphs. Lines next to each other join into one paragraph. */
export function parseMemo(body: string): Block[] {
  const blocks: Block[] = [];
  let para: string[] = [];
  const words = (s: string): Word[] => {
    const out: Word[] = [];
    // **bold** runs: odd pieces after splitting on ** are bold. An unmatched ** is kept as typed.
    const parts = s.split('**');
    const bal = parts.length % 2 === 1;
    parts.forEach((p, i) => {
      const bold = bal && i % 2 === 1;
      const text = !bal && i > 0 ? `**${p}` : p;
      for (const w of text.split(/\s+/).filter(Boolean)) out.push({ t: w, b: bold });
    });
    return out;
  };
  const flush = () => { if (para.length) blocks.push({ kind: 'p', words: words(para.join(' ')) }); para = []; };
  for (const raw of body.replace(/\r\n?/g, '\n').split('\n')) {
    const line = raw.trim();
    if (!line) { flush(); continue; }
    const h = /^#{1,3}\s+(.*)$/.exec(line);
    const li = /^(?:[-*•])\s+(.*)$/.exec(line);
    if (h) { flush(); blocks.push({ kind: 'h', words: words(h[1]) }); } else if (li) { flush(); blocks.push({ kind: 'li', words: words(li[1]) }); } else para.push(line);
  }
  flush();
  return blocks.filter((b) => b.words.length);
}

class Pen {
  page!: PDFPage; y = 0;
  constructor(private doc: PDFDocument, private font: PDFFont, private bold: PDFFont) { this.newPage(); }
  newPage() { this.page = this.doc.addPage([PAGE.w, PAGE.h]); this.y = PAGE.h - M; }
  need(h: number) { if (this.y - h < M + 20) { this.newPage(); } }
  /** Lays words out across the width, wrapping, each word in its own weight. */
  words(ws: Word[], o: { size: number; x: number; lead: number; bullet?: boolean }) {
    const width = PAGE.w - M - o.x;
    const space = (w: Word) => (w.b ? this.bold : this.font).widthOfTextAtSize(' ', o.size);
    let line: { w: Word; x: number }[] = []; let x = 0; let first = true;
    const emit = () => {
      this.need(o.lead);
      if (first && o.bullet) this.page.drawCircle({ x: o.x - 10, y: this.y - o.size * 0.68, size: 1.9, color: INK });
      for (const p of line) this.page.drawText(p.w.t, { x: o.x + p.x, y: this.y - o.size, size: o.size, font: p.w.b ? this.bold : this.font, color: INK });
      this.y -= o.lead; line = []; x = 0; first = false;
    };
    for (const raw of ws) {
      const w = { ...raw, t: pdfSafe(raw.t) };
      const f = w.b ? this.bold : this.font;
      const ww = f.widthOfTextAtSize(w.t, o.size);
      const gap = line.length ? space(w) : 0;
      if (line.length && x + gap + ww > width) emit();
      line.push({ w, x: line.length ? x + space(w) : 0 });
      x = (line.length > 1 ? x + space(w) : 0) + ww;
    }
    if (line.length) emit();
  }
}

/** The memo as a PDF: letterhead, To / From / Date / Subject, the body, and "Page n of N" on every page. */
export async function renderMemo(m: MemoInput, logo?: { data: Buffer; png: boolean } | null): Promise<{ pdf: Buffer; pages: number }> {
  const doc = await PDFDocument.create();
  doc.setTitle(pdfSafe(m.title)); doc.setAuthor(pdfSafe(m.from || m.company)); doc.setProducer('PTR'); doc.setCreator('PTR');
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  let img: PDFImage | null = null;
  if (logo) { try { img = logo.png ? await doc.embedPng(logo.data) : await doc.embedJpg(logo.data); } catch { img = null; } }
  const pen = new Pen(doc, font, bold);
  const p = pen.page;

  // Letterhead: the logo (or the company name) on the left, MEMO on the right, a rule under both.
  const top = PAGE.h - M + 14;
  if (img) {
    const h = 44; const w = Math.min(190, (img.width / img.height) * h);
    p.drawImage(img, { x: M, y: top - h, width: w, height: (w / img.width) * img.height });
  } else p.drawText(pdfSafe(m.company), { x: M, y: top - 22, size: 16, font: bold, color: BRAND });
  const memoW = bold.widthOfTextAtSize('MEMO', 26);
  p.drawText('MEMO', { x: PAGE.w - M - memoW, y: top - 30, size: 26, font: bold, color: BRAND });
  pen.y = top - 58;
  p.drawRectangle({ x: M, y: pen.y, width: PAGE.w - 2 * M, height: 2, color: BRAND });
  pen.y -= 18;

  const field = (label: string, value: string, strong = false) => {
    if (!value.trim()) return;
    p.drawText(label, { x: M, y: pen.y - 10, size: 9.5, font: bold, color: GREY });
    const before = pen.y;
    pen.words(value.split(/\s+/).filter(Boolean).map((t) => ({ t, b: strong })), { size: 10.5, x: M + 70, lead: 15 });
    if (pen.y === before) pen.y -= 15;
    pen.y -= 3;
  };
  field('TO', m.to);
  field('FROM', m.from);
  field('DATE', fmt(m.date));
  field('SUBJECT', m.title, true);
  field('REVISION', m.rev);
  pen.y -= 4;
  pen.page.drawRectangle({ x: M, y: pen.y, width: PAGE.w - 2 * M, height: 0.75, color: rgb(0.8, 0.82, 0.86) });
  pen.y -= 20;

  for (const b of parseMemo(m.body)) {
    if (b.kind === 'h') { pen.need(40); pen.y -= 4; pen.words(b.words.map((w) => ({ ...w, b: true })), { size: 12.5, x: M, lead: 17 }); pen.y -= 4; }
    else if (b.kind === 'li') { pen.words(b.words, { size: 10.5, x: M + 18, lead: 15, bullet: true }); pen.y -= 3; }
    else { pen.words(b.words, { size: 10.5, x: M, lead: 15 }); pen.y -= 9; }
  }

  const pages = doc.getPages();
  pages.forEach((pg, i) => {
    const left = pdfSafe(`${m.company} · ${m.title} · ${m.rev}`);
    const short = font.widthOfTextAtSize(left, 7.5) > PAGE.w - 2 * M - 80 ? `${left.slice(0, 90)}…` : left;
    pg.drawText(short, { x: M, y: 30, size: 7.5, font, color: GREY });
    const r = `Page ${i + 1} of ${pages.length}`;
    pg.drawText(r, { x: PAGE.w - M - font.widthOfTextAtSize(r, 7.5), y: 30, size: 7.5, font, color: GREY });
  });
  return { pdf: Buffer.from(await doc.save()), pages: pages.length };
}
