// The expiry report as a printed report (Reports page, "Download report"): what training to plan, for the sections
// and pilots chosen. Laid out for a chief pilot planning courses and checks, not as a copy of the screen:
//
//   Header        company, title ("Training to plan: next 90 days"), what was checked, when and by whom
//   Summary       four coloured boxes: already expired, within 30, 31 to 60, 61 to 90 days (and not done)
//   By training   one block per course or check, most urgent first: how many pilots, the first date, and each
//                 pilot with their date, so a session can be planned for everyone who needs it
//   By pilot      one line per pilot: how many in each band and their next date
//
// Every page carries the company, what the report covers and "page N of M". Built with pdf-lib, no external tools.
import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage, type RGB } from 'pdf-lib';
import { fmt } from '../rules/dates.js';
import { brandFor, drawBrand, embedLogo, localStamp } from './branding.js';
import type { DB } from '../db/db.js';
import type { Band, ExpiryReport } from './reports.js';

const PAGE = { w: 595.28, h: 841.89 };
const M = 40;
const W = PAGE.w - 2 * M;
const EXTRA = new Set('–—‘’“”•…'.split(''));
const clean = (s: unknown) => String(s ?? '').normalize('NFC').split('').map((c) => (c.charCodeAt(0) < 256 && c.charCodeAt(0) >= 32) || EXTRA.has(c) ? c : '?').join('');
const hex = (h: string): RGB => rgb(parseInt(h.slice(1, 3), 16) / 255, parseInt(h.slice(3, 5), 16) / 255, parseInt(h.slice(5, 7), 16) / 255);
const INK = hex('#101828'); const MUTED = hex('#667085'); const LINE = hex('#E4E7EC'); const NAVY = hex('#0B1F3A');

type Kind = Band | 'missing';
export const KIND: Record<Kind, { label: string; short: string; fg: RGB; bg: RGB }> = {
  expired: { label: 'Already expired', short: 'Expired', fg: hex('#B42318'), bg: hex('#FEF3F2') },
  // 30 and 60 days in clearly different colours (orange, then yellow), so they can't be mixed up on paper.
  d30: { label: 'Within 30 days', short: '30 days', fg: hex('#C4320A'), bg: hex('#FFF4ED') },
  d60: { label: '31 to 60 days', short: '60 days', fg: hex('#A15C07'), bg: hex('#FEF7C3') },
  d90: { label: '61 to 90 days', short: '90 days', fg: hex('#175CD3'), bg: hex('#EFF8FF') },
  later: { label: 'Later', short: 'Later', fg: hex('#067647'), bg: hex('#ECFDF3') },
  missing: { label: 'Not done yet', short: 'Not done', fg: hex('#B42318'), bg: hex('#FEF3F2') },
};

const daysWords = (n: number) => (n === 0 ? 'today' : n > 0 ? `in ${n} day${n === 1 ? '' : 's'}` : `${-n} day${n === -1 ? '' : 's'} ago`);

/** One line in a training block or a pilot line: who, when, how urgent. */
interface Entry { pilotId: number; pilot: string; itemId: number; item: string; section: string; kind: Kind; date: string | null; days: number | null; note: string }

export function entriesOf(r: ExpiryReport): Entry[] {
  return [
    ...r.rows.map((x) => ({ pilotId: x.pilotId, pilot: x.pilot, itemId: x.itemId, item: x.item, section: x.section, kind: x.band as Kind, date: x.expiresOn, days: x.days,
      note: [x.status ? `${x.status} in Skyline` : '', x.pending ? 'Renewal waiting for approval' : '', x.essential ? '' : 'Not essential'].filter(Boolean).join(' · ') })),
    ...r.missing.map((x) => ({ pilotId: x.pilotId, pilot: x.pilot, itemId: x.itemId, item: x.item, section: x.section, kind: 'missing' as Kind, date: x.dueBy, days: null,
      note: [x.status ? `${x.status} in Skyline` : '', x.dueBy ? `New item, due by ${fmt(x.dueBy)}` : '', x.pending ? 'Sent, waiting for approval' : '', x.essential ? '' : 'Not essential'].filter(Boolean).join(' · ') })),
  ];
}
const URGENT: Kind[] = ['expired', 'missing', 'd30', 'd60', 'd90', 'later'];
/** Most urgent first: by kind, then date. */
const byUrgency = (a: Entry, b: Entry) => URGENT.indexOf(a.kind) - URGENT.indexOf(b.kind) || (a.date ?? '9999').localeCompare(b.date ?? '9999') || a.pilot.localeCompare(b.pilot);

/** The trainings to plan: one group per item, the most urgent group first. */
export function byTraining(entries: Entry[]) {
  const m = new Map<number, Entry[]>();
  for (const e of entries) m.set(e.itemId, [...(m.get(e.itemId) ?? []), e]);
  return [...m.values()].map((es) => es.sort(byUrgency)).sort((a, b) => byUrgency(a[0], b[0]) || a[0].item.localeCompare(b[0].item));
}

class Doc {
  page!: PDFPage; y = 0; pages: PDFPage[] = [];
  /** The font set on this page. Naming the font on every drawText writes it into the page again, twice, each time. */
  private set: PDFFont | null = null;
  constructor(public doc: PDFDocument, public font: PDFFont, public bold: PDFFont, public running: string) {}
  newPage() {
    this.page = this.doc.addPage([PAGE.w, PAGE.h]); this.pages.push(this.page); this.set = null;
    this.y = PAGE.h - M;
    if (this.pages.length > 1) { this.say(this.running, M, this.y - 8, 8, { color: MUTED }); this.y -= 22; }
  }
  need(h: number) { if (this.y - h < M + 14) this.newPage(); }
  say(t: string, x: number, y: number, size: number, o: { bold?: boolean; color?: RGB; max?: number } = {}) {
    const f = o.bold ? this.bold : this.font;
    let s = clean(t);
    if (o.max) while (s.length > 1 && f.widthOfTextAtSize(s, size) > o.max) s = s.slice(0, -2) + '…';
    if (this.set !== f) { this.page.setFont(f); this.set = f; }
    this.page.drawText(s, { x, y, size, color: o.color ?? INK });
    return f.widthOfTextAtSize(s, size);
  }
  pill(k: Kind, x: number, y: number) {
    const t = KIND[k].short; const size = 7; const w = this.bold.widthOfTextAtSize(t, size) + 10;
    this.page.drawRectangle({ x, y: y - 3, width: w, height: 12, color: KIND[k].bg, borderColor: KIND[k].fg, borderWidth: 0.4 });
    this.say(t, x + 5, y, size, { bold: true, color: KIND[k].fg });
    return w;
  }
  heading(t: string, sub = '') {
    this.need(60);
    this.y -= 8;
    this.say(t, M, this.y - 14, 14, { bold: true, color: NAVY });
    if (sub) this.say(sub, M + this.bold.widthOfTextAtSize(clean(t), 14) + 8, this.y - 13, 9, { color: MUTED });
    this.y -= 22;
    this.page.drawLine({ start: { x: M, y: this.y }, end: { x: PAGE.w - M, y: this.y }, thickness: 1, color: NAVY });
    this.y -= 10;
  }
}

export async function buildExpiryPdf(db: DB, r: ExpiryReport, o: { generatedBy: string; dataDir?: string; sectionNames: Record<string, string>; allSections: boolean; allPilots: boolean; expired: boolean; missing: boolean; practical?: boolean; items?: number; source?: string }) {
  const doc = await PDFDocument.create();
  const brand = brandFor(db, o.dataDir);
  // The Practical training report: only training delivered on or about the aircraft, no online courses.
  const title = `${o.practical ? 'Practical training' : 'Training'} to plan: next ${r.days} days`;
  doc.setTitle(`${title} (${fmt(r.on)})`); doc.setProducer('PTR'); doc.setCreationDate(new Date());
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const sections = o.allSections ? 'All sections' : r.sections.map((s) => o.sectionNames[s] ?? s).join(', ');
  const pilots = o.source ? `Everyone in the file with something due (${r.pilots.length})` : o.allPilots ? `All active pilots (${r.pilots.length})` : r.pilots.map((p) => p.name).join(', ');
  const d = new Doc(doc, font, bold, `${brand.name} · ${title} · as of ${fmt(r.on)}`);
  d.newPage();

  // Header
  drawBrand(d.page, await embedLogo(doc, brand), brand.name, bold, { top: PAGE.h - 30, margin: M });
  d.y = PAGE.h - 84;
  d.say(title, M, d.y, 22, { bold: true, color: NAVY }); d.y -= 20;
  d.say(`As of ${fmt(r.on)}`, M, d.y, 10, { color: MUTED }); d.y -= 18;
  const training = o.practical ? `Practical training only: checks, flight training, ground school, emergency procedures, practical and de-ice training (${o.items} items). Online courses left out.`
    : o.items ? `${o.items} chosen item${o.items === 1 ? '' : 's'}` : '';
  const facts: [string, string][] = [o.source ? ['From', o.source] : ['Sections', sections], ...(training ? [['Training', training] as [string, string]] : []), ['Pilots', pilots], ['Prepared', `${localStamp(new Date().toISOString())} by ${o.generatedBy}`]];
  for (const [k, v] of facts) {
    const lines = wrap(bold, font, v, 9, W - 70);
    d.say(k, M, d.y, 9, { bold: true, color: MUTED });
    lines.forEach((l, i) => d.say(l, M + 70, d.y - i * 12, 9));
    d.y -= lines.length * 12 + 2;
  }
  d.y -= 10;

  // Summary boxes
  const entries = entriesOf(r);
  // A report read from another system also shows what that system flagged (Pending, Expired...) whatever its date.
  const has = (k: Kind) => entries.some((e) => e.kind === k);
  const kinds: Kind[] = [...(o.expired || has('expired') ? ['expired' as Kind] : []), 'd30', ...(r.days > 30 ? ['d60' as Kind] : []), ...(r.days > 60 ? ['d90' as Kind] : []),
    ...(has('later') ? ['later' as Kind] : []), ...(o.missing || has('missing') ? ['missing' as Kind] : [])];
  const gap = 8; const bw = (W - gap * (kinds.length - 1)) / kinds.length; const bh = 54;
  kinds.forEach((k, i) => {
    const x = M + i * (bw + gap);
    const n = entries.filter((e) => e.kind === k).length;
    const people = new Set(entries.filter((e) => e.kind === k).map((e) => e.pilotId)).size;
    d.page.drawRectangle({ x, y: d.y - bh, width: bw, height: bh, color: KIND[k].bg, borderColor: KIND[k].fg, borderWidth: 0.6 });
    d.say(KIND[k].label, x + 8, d.y - 14, 8.5, { bold: true, color: KIND[k].fg, max: bw - 16 });
    d.say(String(n), x + 8, d.y - 38, 20, { bold: true, color: KIND[k].fg });
    d.say(n ? `${people} pilot${people === 1 ? '' : 's'}` : '', x + 14 + bold.widthOfTextAtSize(String(n), 20), d.y - 37, 8.5, { color: MUTED });
  });
  d.y -= bh + 20;
  const groups = byTraining(entries);
  d.say(entries.length === 0 ? 'Nothing to plan: nothing in these sections expires in this period.'
    : `${groups.length} training item${groups.length === 1 ? '' : 's'} to plan for ${new Set(entries.map((e) => e.pilotId)).size} pilot${new Set(entries.map((e) => e.pilotId)).size === 1 ? '' : 's'}, most urgent first.`, M, d.y, 10, { bold: true });
  d.y -= 10;

  // By training
  if (groups.length) d.heading('By training', 'who needs each course or check, and by when');
  for (const g of groups) {
    const first = g[0];
    const rowH = 15;
    d.need(30 + Math.min(g.length, 3) * rowH);
    // Block title: item, section, how many and the first date.
    d.page.drawRectangle({ x: M, y: d.y - 20, width: W, height: 20, color: hex('#F2F4F7') });
    d.page.drawRectangle({ x: M, y: d.y - 20, width: 3, height: 20, color: KIND[first.kind].fg });
    const right = `${g.length} pilot${g.length === 1 ? '' : 's'}${first.date ? ` · first ${first.kind === 'expired' ? 'expired' : 'due'} ${fmt(first.date)}` : ''}`;
    const rw = bold.widthOfTextAtSize(clean(right), 8.5);
    const tw = d.say(first.item, M + 10, d.y - 14, 10.5, { bold: true, max: W - rw - 40 - Math.min(font.widthOfTextAtSize(clean(first.section), 8), 120) });
    d.say(first.section, M + 16 + tw, d.y - 13.5, 8, { color: MUTED, max: W - rw - tw - 40 });
    d.say(right, PAGE.w - M - 8 - rw, d.y - 13.5, 8.5, { bold: true, color: KIND[first.kind].fg });
    d.y -= 24;
    for (const e of g) {
      d.need(rowH + 2);
      d.pill(e.kind, M + 10, d.y - 9);
      d.say(e.pilot, M + 70, d.y - 9, 9, { bold: true, max: 150 });
      d.say(e.date ? fmt(e.date) : '—', M + 230, d.y - 9, 9);
      d.say(e.days != null ? (e.kind === 'expired' ? `expired ${daysWords(e.days)}` : daysWords(e.days)) : '', M + 300, d.y - 9, 8.5, { color: MUTED });
      d.say(e.note, M + 380, d.y - 9, 8, { color: MUTED, max: W - 380 });
      d.y -= rowH;
      d.page.drawLine({ start: { x: M + 10, y: d.y + 2 }, end: { x: PAGE.w - M, y: d.y + 2 }, thickness: 0.3, color: LINE });
    }
    d.y -= 8;
  }

  // By pilot
  const pilotsWith = [...new Set(entries.map((e) => e.pilotId))].map((id) => entries.filter((e) => e.pilotId === id).sort(byUrgency));
  if (pilotsWith.length) {
    d.heading('By pilot', 'how many each pilot has, and what is next');
    const cols: { h: string; x: number; k?: Kind }[] = [{ h: 'Pilot', x: 0 }, ...kinds.map((k, i) => ({ h: KIND[k].short, x: 150 + i * 42, k })), { h: 'Most urgent', x: 150 + kinds.length * 42 + 6 }];
    d.need(40);
    d.page.drawRectangle({ x: M, y: d.y - 16, width: W, height: 16, color: hex('#F2F4F7') });
    for (const c of cols) d.say(c.h, M + 6 + c.x, d.y - 11, 8, { bold: true, color: c.k ? KIND[c.k].fg : MUTED });
    d.y -= 18;
    for (const es of pilotsWith.sort((a, b) => byUrgency(a[0], b[0]))) {
      d.need(16);
      d.say(es[0].pilot, M + 6, d.y - 10, 9, { bold: true, max: 140 });
      for (const c of cols) if (c.k) { const n = es.filter((e) => e.kind === c.k).length; d.say(n ? String(n) : '·', M + 6 + c.x + 8, d.y - 10, 9, { bold: !!n, color: n ? KIND[c.k].fg : MUTED }); }
      const top = es[0];
      const last = cols[cols.length - 1].x;
      d.say(`${top.item}${top.date ? `, ${fmt(top.date)}` : ''}`, M + 6 + last, d.y - 10, 8.5, { max: W - last - 10 });
      d.y -= 15;
      d.page.drawLine({ start: { x: M, y: d.y + 2 }, end: { x: PAGE.w - M, y: d.y + 2 }, thickness: 0.3, color: LINE });
    }
  }

  // Page numbers
  d.pages.forEach((p, i) => {
    const t = `Page ${i + 1} of ${d.pages.length}`;
    p.drawText(t, { x: PAGE.w - M - font.widthOfTextAtSize(t, 8), y: 20, size: 8, font, color: MUTED });
    p.drawText(clean(`${brand.name} · PTR expiry report`), { x: M, y: 20, size: 8, font, color: MUTED });
  });
  return doc.save();
}

function wrap(_bold: PDFFont, font: PDFFont, text: string, size: number, width: number) {
  const words = clean(text).split(/\s+/); const lines: string[] = []; let line = '';
  for (const w of words) { const t = line ? `${line} ${w}` : w; if (font.widthOfTextAtSize(t, size) > width && line) { lines.push(line); line = w; } else line = t; }
  if (line) lines.push(line);
  return lines.slice(0, 4);
}
