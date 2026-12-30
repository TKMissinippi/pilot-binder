// Audit pack PDF for one pilot, laid out like the binder so an inspector can find their way in it.
//
// Two kinds. The standard pack (the default) holds what is current: each item's current record and its document,
// plus the training trail: the dates and validity of every earlier (superseded) record, without their documents.
// The history pack (history: true) adds everything an inspector might ask for afterwards: every earlier version and
// its document, records waiting for approval or sent back, checks not passed, the Archive and the full audit trail.
// The history pack is laid out as follows:
//
//   Cover        the pilot, the audit-log check, and how the pack is arranged
//   Contents     every section and item in the company's binder order, with its status and page number (clickable)
//   Sections     a divider page per section (its items at a glance), then each item: its record and full history
//                (initial and every recurrent, who entered and who approved, how the date was set), followed by its
//                documents: the current one first, then any waiting for approval, then older versions newest first.
//                Documents filed to the section without a record come after its items.
//   Archive      items no longer required (an earlier position), laid out the same way
//   Audit trail  everything logged about this pilot
//
// Every page is numbered, every document page carries a label at its foot (section, item, version), and the PDF has
// bookmarks for every section, item and document. Built with pdf-lib, no external tools.
import {
  PDFDocument, PDFName, PDFHexString, StandardFonts, rgb, degrees,
  type PDFFont, type PDFPage, type PDFRef, type PDFDict,
} from 'pdf-lib';
import type { AppContext } from '../context.js';
import type { Actor } from '../security/permissions.js';
import { binderFor, ruleLabel, type BinderItem } from './binder.js';
import { verifyAuditChain } from '../security/audit.js';
import { fmt, today } from '../rules/dates.js';
import { loadTagGraph, directTagIds, pilotEffectiveTags, positionsOf } from './tags.js';
import { getSettings } from './settings.js';
import { mayOpenDocument } from './formFlow.js';
import { brandFor, drawBrand, embedLogo, localStamp } from './branding.js';
import { SELF_ENTERED, SELF_ABOUT } from './records.js';

/** How a record was approved without a second person (records.self_approved), in the words of the audit pack. */
const selfNote = (flags: number | null) => {
  const says = [flags && flags & SELF_ENTERED ? 'entered and approved by the same person' : '', flags && flags & SELF_ABOUT ? 'approved by the pilot it is about' : ''].filter(Boolean);
  return says.length ? ` (${says.join('; ')})` : '';
};
import { auditSentence } from './auditText.js';
import { SECTION_ORDER } from './sections.js';
import { failedChecksFor, type FailedCheck } from './failedChecks.js';

const A4 = { w: 595.28, h: 841.89 };
const M = 42;
const EXTRA = new Set('–—‘’“”•…€›'.split(''));
const clean = (s: unknown) => String(s ?? '').normalize('NFC').split('').map((c) => (c.charCodeAt(0) < 256 && c.charCodeAt(0) >= 32) || EXTRA.has(c) ? c : c === '\n' ? ' ' : '?').join('');
const d = (s?: string | null) => (s ? fmt(s.slice(0, 10)) : '—');
const STATUS: Record<string, string> = { expired: 'Expired', due30: 'Due within 30 days', due60: 'Due within 60 days', due90: 'Due within 90 days', current: 'Current', on_file: 'On file', confirm: 'Rule to confirm', missing: 'Missing', pending: 'Pending approval', na: 'Not applicable' };
const INK: [number, number, number] = [0.1, 0.1, 0.12];
const GREY: [number, number, number] = [0.35, 0.35, 0.4];

/** A table cell: text, or a page number filled in once the page it points to is known (the row then links to it). */
type Cell = string | { ref: string };
type Row = Cell[] | { cells: Cell[]; bold?: boolean; shade?: boolean };

export class Writer {
  page!: PDFPage; index = -1; y = 0;
  /** Page numbers to write once every page exists: where, and which target. */
  refs: { index: number; x: number; y: number; size: number; bold: boolean; ref: string }[] = [];
  /** Clickable areas (contents rows, summary rows) and the target they go to. */
  links: { index: number; rect: [number, number, number, number]; ref: string }[] = [];
  constructor(public doc: PDFDocument, public font: PDFFont, public bold: PDFFont, public footer: string) { this.newPage(); }
  newPage() {
    this.page = this.doc.addPage([A4.w, A4.h]);
    this.index = this.doc.getPageCount() - 1;
    this.y = A4.h - M;
    this.page.drawText(clean(this.footer), { x: M, y: 22, size: 7, font: this.font, color: rgb(0.45, 0.45, 0.45) });
  }
  need(h: number) { if (this.y - h < 40) this.newPage(); }
  wrap(text: string, size: number, width: number, font = this.font) {
    const words = clean(text).split(/\s+/); const lines: string[] = []; let line = '';
    for (const w of words) {
      const t = line ? `${line} ${w}` : w;
      if (font.widthOfTextAtSize(t, size) > width && line) { lines.push(line); line = w; } else line = t;
    }
    if (line) lines.push(line);
    return lines.length ? lines : [''];
  }
  text(t: string, o: { size?: number; bold?: boolean; color?: [number, number, number]; gap?: number; indent?: number } = {}) {
    const size = o.size ?? 9; const font = o.bold ? this.bold : this.font; const x = M + (o.indent ?? 0);
    for (const l of this.wrap(t, size, A4.w - M - x, font)) {
      this.need(size + 3);
      this.page.drawText(l, { x, y: this.y - size, size, font, color: rgb(...(o.color ?? INK)) });
      this.y -= size + 3;
    }
    this.y -= o.gap ?? 2;
  }
  /** A shaded bar with a title, as at the top of each item. */
  bar(title: string, right = '') {
    const size = 10.5; const h = size + 10;
    this.need(h + 60);
    this.page.drawRectangle({ x: M, y: this.y - h, width: A4.w - 2 * M, height: h, color: rgb(0.89, 0.92, 0.96) });
    const rw = right ? this.bold.widthOfTextAtSize(clean(right), 8.5) : 0;
    const t = this.wrap(title, size, A4.w - 2 * M - rw - 24, this.bold)[0];
    this.page.drawText(t, { x: M + 6, y: this.y - size - 4, size, font: this.bold, color: rgb(0.08, 0.16, 0.3) });
    if (right) this.page.drawText(clean(right), { x: A4.w - M - 6 - rw, y: this.y - size - 3, size: 8.5, font: this.bold, color: rgb(0.08, 0.16, 0.3) });
    this.y -= h + 5;
  }
  table(cols: { h: string; w: number }[], rows: Row[], o: { size?: number; header?: boolean } = {}) {
    const size = o.size ?? 7.5;
    const total = cols.reduce((n, c) => n + c.w, 0); const scale = (A4.w - 2 * M) / total;
    const ws = cols.map((c) => c.w * scale);
    const drawRow = (cells: Cell[], style: { header?: boolean; bold?: boolean; shade?: boolean }) => {
      const font = style.header || style.bold ? this.bold : this.font;
      const wrapped = cells.map((c, i) => (typeof c === 'string' ? this.wrap(c, size, ws[i] - 4, font) : ['']));
      const h = Math.max(...wrapped.map((l) => l.length)) * (size + 2) + 4;
      if (this.y - h < 40) { this.newPage(); if (!style.header && o.header !== false) drawRow(cols.map((c) => c.h), { header: true }); }
      if (style.header || style.shade) this.page.drawRectangle({ x: M, y: this.y - h, width: A4.w - 2 * M, height: h, color: style.header ? rgb(0.93, 0.94, 0.96) : rgb(0.96, 0.97, 0.98) });
      let x = M;
      let link: string | null = null;
      wrapped.forEach((lines, i) => {
        const c = cells[i];
        if (typeof c !== 'string') { this.refs.push({ index: this.index, x: x + 2, y: this.y - size - 2, size, bold: !!style.bold, ref: c.ref }); link = c.ref; }
        lines.forEach((l, j) => this.page.drawText(l, { x: x + 2, y: this.y - 2 - (j + 1) * (size + 2) + 2, size, font, color: rgb(...INK) }));
        x += ws[i];
      });
      if (link) this.links.push({ index: this.index, rect: [M, this.y - h, A4.w - M, this.y], ref: link });
      this.page.drawLine({ start: { x: M, y: this.y - h }, end: { x: A4.w - M, y: this.y - h }, thickness: 0.3, color: rgb(0.8, 0.8, 0.82) });
      this.y -= h;
    };
    if (o.header !== false) drawRow(cols.map((c) => c.h), { header: true });
    for (const r of rows) Array.isArray(r) ? drawRow(r, {}) : drawRow(r.cells, { bold: r.bold, shade: r.shade });
    this.y -= 8;
  }
}

interface RecRow {
  id: number; item_id: number; version: number; completed_on: string | null; expires_on: string | null; status: string;
  document_id: number | null; explanation: string | null; override_reason: string | null; note: string | null;
  self_approved: number | null; decision_note: string | null; created_at: string; decided_at: string | null;
  item: string; personal: number; entered: string; decided: string | null;
}
interface Group { key: string; title: string; num: string; archive?: boolean; items: BinderItem[]; loose: { id: number; filename: string; created_at: string }[] }

/** How long a record was valid, from its completion date to its expiry, in the words of the pack ("12 months, to end of month"). */
export function validity(completed: string | null, expires: string | null): string {
  if (!expires) return completed ? 'No expiry' : '—';
  if (!completed || expires < completed) return '—';
  const [y1, m1, d1] = completed.slice(0, 10).split('-').map(Number);
  const [y2, m2, d2] = expires.slice(0, 10).split('-').map(Number);
  const lastDay = new Date(Date.UTC(y2, m2, 0)).getUTCDate();
  let months = (y2 - y1) * 12 + (m2 - m1);
  const eom = d2 === lastDay && d1 !== lastDay && months > 0;
  if (!eom && d2 < d1) months -= 1;
  if (months < 1) {
    const days = Math.round((Date.UTC(y2, m2 - 1, d2) - Date.UTC(y1, m1 - 1, d1)) / 86400000);
    return `${days} day${days === 1 ? '' : 's'}`;
  }
  const extra = eom ? '' : Math.round((Date.UTC(y2, m2 - 1, d2) - Date.UTC(y1, m1 - 1 + months, d1)) / 86400000);
  return `${months} month${months === 1 ? '' : 's'}${eom ? ', to end of month' : extra ? `, ${extra} day${extra === 1 ? '' : 's'}` : ''}`;
}

/** How one version is described: against the item's current record. */
function versionLabel(r: RecRow, currentId: number | null, archived: boolean) {
  if (r.id === currentId) return archived ? 'Last on file' : 'Current';
  if (r.status === 'pending') return 'Waiting for approval';
  if (r.status === 'rejected') return 'Sent back';
  return 'Older version';
}

export async function buildAuditPack(ctx: AppContext, pilotId: number, o: { withDocuments: boolean; generatedBy: string; actor: Actor; history?: boolean }) {
  const history = !!o.history;
  const { db } = ctx;
  const p = db.prepare('SELECT * FROM pilots WHERE id = ?').get(pilotId) as any;
  const doc = await PDFDocument.create();
  doc.setTitle(`${history ? 'Training record with history' : 'Training record'} – ${p.name}`); doc.setProducer('PTR'); doc.setCreationDate(new Date());
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const brand = brandFor(db, ctx.cfg?.dataDir);
  const w = new Writer(doc, font, bold, `${brand.name} · Pilot training record${history ? ' with history' : ''} · ${p.name} · generated ${fmt(today())} by ${o.generatedBy}`);
  const targets = new Map<string, number>();
  const mark = (ref: string) => { if (!targets.has(ref)) targets.set(ref, w.index); };
  drawBrand(w.page, await embedLogo(doc, brand), brand.name, bold);
  w.y -= 34;

  const hidePersonal = o.actor.role === 'training_captain';
  const g = loadTagGraph(db);
  const given = directTagIds(db, pilotId).map((id) => g.tags.get(id)!.name).sort();
  const positions = positionsOf(g, pilotEffectiveTags(db, pilotId, g)).map((t) => t.name).sort();
  const chain = verifyAuditChain(db);
  const lastHash = (db.prepare('SELECT id, hash FROM audit_log ORDER BY id DESC LIMIT 1').get() as any) ?? { id: 0, hash: '' };
  const items = binderFor(db, pilotId).filter((i) => !(hidePersonal && i.personal));

  // Every record, newest first within each item (by the date it was done: version numbers follow the order the
  // records were entered, which for paperwork filed late is not the order they happened in).
  const recs = (db.prepare(`SELECT r.*, i.name AS item, i.personal, e.name AS entered, a.name AS decided FROM records r JOIN training_items i ON i.id = r.item_id
    JOIN users e ON e.id = r.entered_by LEFT JOIN users a ON a.id = r.decided_by WHERE r.pilot_id = ?
    ORDER BY COALESCE(r.completed_on, '') DESC, r.id DESC`).all(pilotId) as RecRow[]).filter((r) => !(hidePersonal && r.personal));
  const recsOf = new Map<number, RecRow[]>();
  for (const r of recs) recsOf.set(r.item_id, [...(recsOf.get(r.item_id) ?? []), r]);
  const canOpen = (docId: number | null) => !!docId && o.withDocuments && mayOpenDocument(db, ctx.policy, o.actor, docId);

  /** An item's versions in the order the pack shows them: current, waiting for approval, then older ones newest first. */
  const ordered = (i: BinderItem) => {
    const list = recsOf.get(i.itemId) ?? [];
    const cur = i.record && !i.record.viaAlternate ? i.record.id : null;
    if (!history) return list.filter((r) => r.id === cur);
    return [...list.filter((r) => r.id === cur), ...list.filter((r) => r.id !== cur && r.status === 'pending'), ...list.filter((r) => r.id !== cur && r.status !== 'pending')];
  };
  /** The standard pack's training trail: an item's earlier approved records (replaced by a newer one), newest first. */
  const pastOf = (i: BinderItem) => {
    const cur = i.record && !i.record.viaAlternate ? i.record.id : null;
    return history ? [] : (recsOf.get(i.itemId) ?? []).filter((r) => r.id !== cur && (r.status === 'superseded' || r.status === 'approved'));
  };
  /** The documents that follow an item, in that order, each once. Sent-back records' documents are left out. */
  const docsOf = (i: BinderItem) => {
    const seen = new Set<number>(); const out: { id: number; rec: RecRow }[] = [];
    for (const r of ordered(i)) if (r.status !== 'rejected' && r.document_id && !seen.has(r.document_id) && canOpen(r.document_id)) { seen.add(r.document_id); out.push({ id: r.document_id, rec: r }); }
    return out;
  };

  // Checks signed as not passed: filed under their item (never a record, so the expiry did not change).
  const failedOf = new Map<number, FailedCheck[]>();
  if (history) for (const c of failedChecksFor(db, pilotId)) if (c.itemId != null && items.some((i) => i.itemId === c.itemId && (i.assignment === 'active' || i.record || i.pending || recsOf.has(i.itemId)))) failedOf.set(c.itemId, [...(failedOf.get(c.itemId) ?? []), c]);
  const underItem = new Set([...failedOf.values()].flat().map((c) => c.documentId).filter((x): x is number => x != null));

  // The binder's sections, in the company's order; the Archive after them, as in the binder.
  const sections = db.prepare(`SELECT id, num, name FROM sections s ORDER BY ${SECTION_ORDER()}`).all() as { id: number; num: string; name: string }[];
  const loose = o.withDocuments ? (db.prepare(`SELECT d.id, d.filename, d.created_at, d.section_id FROM documents d WHERE d.pilot_id = ?
    AND NOT EXISTS (SELECT 1 FROM records r WHERE r.document_id = d.id) AND d.id NOT IN (SELECT sent_document_id FROM form_submissions WHERE sent_document_id IS NOT NULL) ORDER BY d.created_at DESC, d.id DESC`).all(pilotId) as { id: number; filename: string; created_at: string; section_id: number | null }[])
    .filter((x) => !underItem.has(x.id) && mayOpenDocument(db, ctx.policy, o.actor, x.id)) : [];
  const groups: Group[] = sections.map((s) => ({
    key: s.num, num: s.num, title: `${s.num}  ${s.name}`,
    items: items.filter((i) => i.sectionNum === s.num && i.assignment === 'active'),
    loose: loose.filter((x) => x.section_id === s.id),
  })).filter((s) => s.items.length || s.loose.length);
  const archived = items.filter((i) => i.assignment === 'archived' && (i.record || i.pending || recsOf.has(i.itemId)));
  if (history && archived.length) groups.push({ key: 'archive', num: '', title: 'Archive (no longer required)', archive: true, items: archived, loose: [] });
  // Records of an item that is not in this binder at all, and documents filed to no section: nothing is left out.
  const shown = new Set(items.map((i) => i.itemId));
  const strays = [...recsOf.keys()].filter((id) => !shown.has(id));
  const unfiled = loose.filter((x) => x.section_id == null || !sections.some((s) => s.id === x.section_id));
  if (history && (strays.length || unfiled.length)) {
    const asItem = (id: number): BinderItem => {
      const r = recsOf.get(id)![0];
      const row = db.prepare('SELECT s.num, s.name FROM training_items i JOIN sections s ON s.id = i.section_id WHERE i.id = ?').get(id) as { num: string; name: string };
      return { itemId: id, name: r.item, sectionNum: row.num, sectionName: row.name, rule: 'evidence', months: null, strict: false, essential: false, personal: !!r.personal, blocks: false, assignment: 'archived', why: 'Not assigned to this pilot', by: 'office', na: null, record: null, pending: 0, status: 'on_file', daysLeft: null };
    };
    groups.push({ key: 'other', num: '', title: 'Other records', archive: true, items: strays.map(asItem), loose: unfiled });
  }
  const itemRef = (gk: string, i: BinderItem) => `item:${gk}:${i.itemId}`;

  // ---------- Cover ----------
  w.text(history ? 'Pilot training record with history' : 'Pilot training record', { size: 18, bold: true, gap: 6 });
  w.text(p.name, { size: 13, bold: true, gap: 8 });
  w.table([{ h: 'Field', w: 1 }, { h: 'Value', w: 3 }], [
    ['Status', p.status === 'active' ? 'Active' : `Offboarded ${d(p.offboarded_at)}`],
    ['Onboarded', d(p.onboarded_at)],
    ['Licence', p.licence_type],
    ['Tags given', given.join(', ') || '—'],
    ['Positions', positions.join(', ') || '—'],
    ['Items tracked', `${items.filter((i) => i.assignment === 'active').length} required, ${items.filter((i) => i.assignment === 'archived').length} no longer required (kept on file)`],
    ['Company', brand.name],
    ['Generated', `${localStamp(new Date().toISOString())} by ${o.generatedBy}`],
    ...(getSettings(db).retentionNote.trim() ? [['Records retention', getSettings(db).retentionNote.trim()]] : []),
    ['Audit log check', chain.ok ? `Intact: ${chain.checked} entries verified. Last entry #${lastHash.id}, hash ${String(lastHash.hash).slice(0, 16)}…` : `BROKEN at entry ${chain.brokenAt}. Report this to the administrator.`],
  ]);
  w.text('How this pack is arranged', { size: 11, bold: true, gap: 3 });
  for (const t of history ? [
    'It follows the pilot’s binder: each section in the company’s binder order, starting with a divider page that lists the section’s items.',
    'Under each item: its record and full history (every version, who entered it and who approved it, and how its expiry date was set), then its documents. The current document comes first, then any waiting for approval, then older versions from newest to oldest.',
    'Each document page is labelled at its foot with the section, the item and which version it is. Every page is numbered, the contents page links to each item, and the PDF has bookmarks for every section, item and document.',
    `Items no longer required (from an earlier position) are kept in the Archive near the end, followed by the audit trail for this pilot.${o.withDocuments ? '' : ' This copy was made without the documents themselves.'}`,
    'Expiry dates are calculated by the binder’s rules engine and checked by a second person before they count.',
  ] : [
    'It follows the pilot’s binder: each section in the company’s binder order, starting with a divider page that lists the section’s items.',
    `It shows what is current: under each item, its current record (who entered it, who approved it and how its expiry date was set)${o.withDocuments ? ', then its document' : ''}.${o.withDocuments ? ' Documents filed to a section without a training record follow its items.' : ''}`,
    'For the training trail, each item also lists every earlier record it replaced, newest first: when it was completed, when it expired, how long it was valid, when it was replaced (and whether that was in time) and who approved it.',
    'Each document page is labelled at its foot with the section and the item. Every page is numbered, the contents page links to each item, and the PDF has bookmarks for every section, item and document.',
    `The documents of earlier records, items no longer required and the audit trail are kept in the binder and are available on request as a history pack.${o.withDocuments ? '' : ' This copy was made without the documents themselves.'}`,
    'Expiry dates are calculated by the binder’s rules engine and checked by a second person before they count.',
  ]) w.text(`•  ${t}`, { size: 8.5, color: GREY, gap: 3, indent: 4 });

  // ---------- Contents ----------
  w.newPage(); mark('contents');
  w.text('Contents', { size: 15, bold: true, gap: 6 });
  const docCount = (i: BinderItem) => (o.withDocuments ? docsOf(i).length : 0);
  w.table([{ h: 'Section and item', w: 3.4 }, { h: 'Status', w: 1.3 }, { h: 'Expires', w: 1.1 }, { h: 'Documents', w: 0.9 }, { h: 'Page', w: 0.5 }], [
    ...groups.flatMap((s): Row[] => [
      { cells: [s.title, '', '', '', { ref: `sec:${s.key}` }], bold: true, shade: true },
      ...s.items.map((i): Row => [`      ${i.name}`, s.archive ? 'No longer required' : STATUS[i.status] ?? i.status, d(i.record?.expiresOn), String(docCount(i) || '—'), { ref: itemRef(s.key, i) }]),
      ...(s.loose.length ? [[`      Other documents filed to this section`, '', '', String(s.loose.length), { ref: `loose:${s.key}` }] as Row] : []),
    ]),
    ...(history ? [{ cells: ['Audit trail', '', '', '', { ref: 'trail' }], bold: true, shade: true } as Row] : []),
  ]);

  // ---------- Documents ----------
  const docPages = new Map<number, string>(); // page index -> label printed at its foot
  const bookmarks: { title: string; ref: string; kids?: { title: string; ref: string; kids?: { title: string; ref: string }[] }[] }[] = [
    { title: 'Cover and pilot summary', ref: 'cover' }, { title: 'Contents', ref: 'contents' },
  ];
  targets.set('cover', 0);
  /** Appends one document's pages and labels each. Returns the bookmark under its item. */
  const appendDocument = async (docId: number, ref: string, label: string) => {
    const start = doc.getPageCount();
    try {
      const file = await ctx.docs.read(docId);
      if (!file) throw new Error('not found in storage');
      if (file.mime === 'application/pdf') {
        const src = await PDFDocument.load(file.data, { ignoreEncryption: false });
        for (const pg of await doc.copyPages(src, src.getPageIndices())) doc.addPage(pg);
      } else {
        const img = file.mime === 'image/png' ? await doc.embedPng(file.data) : await doc.embedJpg(file.data);
        const pg = doc.addPage([A4.w, A4.h]);
        pg.drawText(clean(`${label} (${file.filename})`), { x: M, y: A4.h - M, size: 9, font: bold });
        const s = Math.min((A4.w - 2 * M) / img.width, (A4.h - 2 * M - 30) / img.height, 1);
        pg.drawImage(img, { x: M, y: A4.h - M - 20 - img.height * s, width: img.width * s, height: img.height * s });
      }
    } catch (e) {
      const pg = doc.addPage([A4.w, A4.h]);
      pg.drawText(clean(`${label}: this document could not be included (${(e as Error).message.slice(0, 80)}). Open it in the binder.`), { x: M, y: A4.h - M - 10, size: 9, font, maxWidth: A4.w - 2 * M });
    }
    const n = doc.getPageCount() - start;
    for (let k = 0; k < n; k++) docPages.set(start + k, `${label} · document page ${k + 1} of ${n}`);
    targets.set(ref, start);
  };
  const versionText = (r: RecRow, label: string) => `${label}${r.completed_on ? `, completed ${d(r.completed_on)}` : ''}${r.expires_on ? `, expires ${d(r.expires_on)}` : ''}`;

  // ---------- Sections ----------
  for (const s of groups) {
    // Divider page.
    w.newPage(); mark(`sec:${s.key}`);
    w.page.drawRectangle({ x: 0, y: A4.h - 150, width: A4.w, height: 150, color: rgb(0.12, 0.22, 0.38) });
    w.page.drawText(clean(s.archive ? (s.key === 'archive' ? 'Archive' : 'Other') : `Section ${s.num}`), { x: M, y: A4.h - 70, size: 14, font: bold, color: rgb(0.78, 0.85, 0.95) });
    w.page.drawText(clean(s.archive ? s.title : s.title.replace(/^\S+\s+/, '')), { x: M, y: A4.h - 110, size: 26, font: bold, color: rgb(1, 1, 1), maxWidth: A4.w - 2 * M });
    w.y = A4.h - 175;
    if (s.key === 'archive') w.text('Items this pilot no longer needs, after a change of position. Their records and documents are kept for audits.', { size: 9, color: GREY, gap: 8 });
    if (s.key === 'other') w.text('Records of items not assigned to this pilot, and documents filed to no section.', { size: 9, color: GREY, gap: 8 });
    w.table([{ h: 'Item', w: 3 }, { h: s.archive ? 'No longer required since' : 'Status', w: 1.4 }, { h: 'Completed', w: 1 }, { h: 'Expires', w: 1 }, { h: 'Documents', w: 0.8 }, { h: 'Page', w: 0.5 }], [
      ...s.items.map((i): Row => [i.name, s.archive ? d(i.archivedAt) : STATUS[i.status] ?? i.status, d(i.record?.completedOn), d(i.record?.expiresOn), String(docCount(i) || '—'), { ref: itemRef(s.key, i) }]),
      ...(s.loose.length ? [['Other documents filed to this section', '', '', '', String(s.loose.length), { ref: `loose:${s.key}` }] as Row] : []),
    ]);
    const secMark = { title: s.archive ? s.title : `${s.num} ${s.title.replace(/^\S+\s+/, '')}`, ref: `sec:${s.key}`, kids: [] as { title: string; ref: string; kids?: { title: string; ref: string }[] }[] };
    bookmarks.push(secMark);

    // Items: cards flow on from one another; an item with documents is followed by them, and the next starts a new page.
    w.newPage();
    let afterDocs = false;
    for (const i of s.items) {
      if (afterDocs) { w.newPage(); afterDocs = false; }
      const vers = ordered(i);
      const docs = docsOf(i);
      const archivedItem = i.assignment === 'archived';
      w.bar(`${i.sectionNum} ${i.sectionName}  ›  ${i.name}`, s.key === 'other' ? 'Not assigned' : archivedItem ? 'No longer required' : STATUS[i.status] ?? i.status);
      mark(itemRef(s.key, i));
      const facts = [
        s.key === 'other' ? null : `Rule: ${ruleLabel(i.rule, i.months, i.strict)}`,
        s.key === 'other' ? null : i.essential ? 'Essential (counts toward being legal to fly)' : null,
        archivedItem ? null : i.why,
      ].filter(Boolean).join('  ·  ');
      if (facts) w.text(facts, { size: 8, color: GREY, gap: 2 });
      if (archivedItem && s.key === 'archive') w.text(`No longer required since ${d(i.archivedAt)}${i.archivedReason ? `: ${i.archivedReason}` : ''}. Kept on file for audits.`, { size: 8.5, gap: 2 });
      if (i.na) w.text(`Not applicable: ${i.na.reason} (${i.na.byName ?? 'an admin'}, ${d(i.na.at)})`, { size: 8.5, gap: 2 });
      if (i.record?.viaAlternate) w.text(`Met by ${i.record.viaAlternate}, completed ${d(i.record.completedOn)}, expires ${d(i.record.expiresOn)}. Its documents are under that item.`, { size: 8.5, gap: 2 });
      if (i.newDueBy) w.text(`New requirement: due by ${d(i.newDueBy)}.`, { size: 8.5, gap: 2 });
      if (!vers.length) w.text(i.na ? 'No record needed.' : !history && recsOf.has(i.itemId) ? `No current record.${i.pending ? ' One is waiting for approval.' : ''}` : 'No record on file.', { size: 8.5, color: GREY, gap: 6 });
      else {
        const docRef = new Map(docs.map((x) => [x.rec.id, `doc:${s.key}:${i.itemId}:${x.id}`]));
        w.table([{ h: 'Version', w: 1.25 }, { h: 'Ver.', w: 0.35 }, { h: 'Completed', w: 0.9 }, { h: 'Expires', w: 0.9 }, { h: 'Entered', w: 1.3 }, { h: 'Decided', w: 1.5 }, { h: 'How the date was set', w: 2.9 }, { h: 'Doc. page', w: 0.6 }],
          vers.map((r): Row => {
            const ref = docRef.get(r.id);
            const label = versionLabel(r, i.record && !i.record.viaAlternate ? i.record.id : null, archivedItem);
            return {
              cells: [label, String(r.version), d(r.completed_on), d(r.expires_on), `${r.entered} ${d(r.created_at)}`,
                r.decided ? `${r.status === 'rejected' ? 'Sent back by ' : ''}${r.decided} ${d(r.decided_at)}${selfNote(r.self_approved)}${r.decision_note ? `: ${r.decision_note}` : ''}` : r.status === 'pending' ? 'Not yet' : '—',
                [r.explanation, r.override_reason ? `Override: ${r.override_reason}` : '', r.note ? `Note: ${r.note}` : ''].filter(Boolean).join(' '),
                ref ? { ref } : r.document_id && r.status !== 'rejected' ? 'not in this copy' : '—'],
              bold: label === 'Current' || label === 'Last on file',
            };
          }), { size: 7 });
      }
      const past = pastOf(i);
      if (past.length) {
        // When each earlier record stopped counting: the completion date of the next newer one.
        const all = (recsOf.get(i.itemId) ?? []).filter((r) => r.status !== 'pending' && r.status !== 'rejected');
        const nextOf = (r: RecRow) => { const k = all.indexOf(r); return k > 0 ? all[k - 1] : null; };
        w.text(`Earlier records (${past.length}), newest first: dates and validity only, for the training trail. Their documents are kept in the binder.`, { size: 8, color: GREY, gap: 2 });
        /** Whether the newer record came before this one expired, or the item lapsed in between. */
        const gap = (r: RecRow, next: RecRow | null) => {
          if (!next?.completed_on || !r.expires_on) return '';
          const days = Math.round((Date.parse(next.completed_on.slice(0, 10)) - Date.parse(r.expires_on.slice(0, 10))) / 86400000);
          return days <= 0 ? ' (renewed in time)' : ` (lapsed ${days} day${days === 1 ? '' : 's'})`;
        };
        w.table([{ h: 'Completed', w: 0.9 }, { h: 'Expires', w: 0.9 }, { h: 'Validity', w: 1.3 }, { h: 'Replaced on', w: 1.3 }, { h: 'Approved', w: 1.5 }, { h: 'How the date was set', w: 3 }],
          past.map((r): Row => {
            const next = nextOf(r);
            return [d(r.completed_on), d(r.expires_on), validity(r.completed_on, r.expires_on), next ? `${d(next.completed_on)}${gap(r, next)}` : '—',
              r.decided ? `${r.decided} ${d(r.decided_at)}${selfNote(r.self_approved)}` : '—',
              [r.explanation, r.override_reason ? `Override: ${r.override_reason}` : ''].filter(Boolean).join(' ')];
          }), { size: 7 });
      }
      const fails = failedOf.get(i.itemId) ?? [];
      if (fails.length) {
        w.text(`Checks not passed (${fails.length}): filed for the record. They did not renew this item or change its expiry date.${fails.some((c) => c.voided) ? ' A voided form was filed wrong and replaced; it is kept to show what happened.' : ''}`, { size: 8, color: GREY, gap: 2 });
        w.table([{ h: 'Date of check', w: 0.9 }, { h: 'Form', w: 3.4 }, { h: 'Result', w: 0.8 }, { h: 'Signed', w: 2 }, { h: 'Doc. page', w: 0.6 }],
          fails.map((c): Row => [d(c.completedOn), `${c.template} (version ${c.version})${c.voided ? ` · VOIDED by ${c.voided.by ?? 'an admin'} ${d(c.voided.at)}: ${c.voided.reason}` : ''}`, c.voided ? 'Voided' : 'Not passed', `${c.signedBy ?? '—'} ${d(c.signedAt?.slice(0, 10) ?? null)}`,
            canOpen(c.documentId) ? { ref: `fail:${s.key}:${i.itemId}:${c.documentId}` } : c.documentId ? 'not in this copy' : '—']), { size: 7 });
      }
      const failDocs = fails.filter((c) => canOpen(c.documentId));
      const kids: { title: string; ref: string }[] = [];
      if (docs.length || failDocs.length) {
        if (docs.length) w.text(`${docs.length === 1 ? 'Its document follows' : `Its ${docs.length} documents follow`}: ${docs.map((x) => versionLabel(x.rec, i.record && !i.record.viaAlternate ? i.record.id : null, archivedItem).toLowerCase()).join(', ')}.`, { size: 8, color: GREY, gap: 6 });
        for (const x of docs) {
          const label = versionText(x.rec, versionLabel(x.rec, i.record && !i.record.viaAlternate ? i.record.id : null, archivedItem));
          const ref = `doc:${s.key}:${i.itemId}:${x.id}`;
          await appendDocument(x.id, ref, `${p.name} · ${s.archive ? 'Archive › ' : ''}${i.sectionNum} ${i.sectionName} › ${i.name} · ${label}`);
          kids.push({ title: label, ref });
        }
        for (const c of failDocs) {
          const ref = `fail:${s.key}:${i.itemId}:${c.documentId}`;
          const label = `${c.voided ? 'Voided form' : 'Check not passed'}, ${d(c.completedOn)}`;
          await appendDocument(c.documentId!, ref, `${p.name} · ${s.archive ? 'Archive › ' : ''}${i.sectionNum} ${i.sectionName} › ${i.name} · ${label} (${c.template})`);
          kids.push({ title: label, ref });
        }
        afterDocs = true;
      } else w.y -= 6;
      secMark.kids.push({ title: i.name, ref: itemRef(s.key, i), ...(kids.length ? { kids } : {}) });
    }
    if (s.loose.length) {
      if (afterDocs) { w.newPage(); afterDocs = false; }
      w.bar(`${s.archive ? '' : `${s.num} `}Other documents filed to this section`, `${s.loose.length} document${s.loose.length === 1 ? '' : 's'}`);
      mark(`loose:${s.key}`);
      w.text('Filed to the binder without a training record (letters, older paperwork). Newest first.', { size: 8, color: GREY, gap: 4 });
      w.table([{ h: 'File', w: 4 }, { h: 'Filed', w: 1 }, { h: 'Doc. page', w: 0.6 }], s.loose.map((x) => [x.filename, d(x.created_at), { ref: `loose:${s.key}:${x.id}` }]), { size: 7 });
      const kids: { title: string; ref: string }[] = [];
      for (const x of s.loose) {
        await appendDocument(x.id, `loose:${s.key}:${x.id}`, `${p.name} · ${s.title} › Other documents · ${x.filename}, filed ${d(x.created_at)}`);
        kids.push({ title: `${x.filename}`, ref: `loose:${s.key}:${x.id}` });
      }
      secMark.kids.push({ title: 'Other documents', ref: `loose:${s.key}`, kids });
    }
  }

  // ---------- Audit trail (history pack only) ----------
  if (history) {
  const trail = db.prepare(`SELECT id, at, actor_label, action, entity, entity_id, detail FROM audit_log WHERE (entity = 'pilot' AND entity_id = ?)
    OR (entity IN ('record','document') AND json_valid(detail) AND json_extract(detail, '$.pilotId') = ?) ORDER BY id`).all(String(pilotId), pilotId) as any[];
  w.newPage(); mark('trail');
  w.text('Audit trail', { size: 15, bold: true, gap: 4 });
  w.text('Everything logged about this pilot’s binder, oldest first.', { size: 8, color: GREY, gap: 6 });
  w.table([{ h: '#', w: 0.5 }, { h: 'When (local time)', w: 1.5 }, { h: 'What happened', w: 4 }], trail.map((t) => [String(t.id), localStamp(t.at), auditSentence(db, t)]), { size: 7 });
  bookmarks.push({ title: 'Audit trail', ref: 'trail' });
  }

  // ---------- Page numbers, document labels, links, bookmarks ----------
  const pages = doc.getPages();
  const total = pages.length;
  for (const r of w.refs) {
    const at = targets.get(r.ref);
    if (at != null) pages[r.index].drawText(String(at + 1), { x: r.x, y: r.y, size: r.size, font: r.bold ? bold : font, color: rgb(0.08, 0.2, 0.45) });
  }
  pages.forEach((pg, k) => {
    const label = docPages.get(k);
    if (label) footOf(pg, clean(`${label} · page ${k + 1} of ${total}`), font);
    else { const t = `Page ${k + 1} of ${total}`; pg.drawText(t, { x: A4.w - M - font.widthOfTextAtSize(t, 7), y: 22, size: 7, font, color: rgb(0.45, 0.45, 0.45) }); }
  });
  const dest = (k: number) => doc.context.obj([pages[k].ref, 'XYZ', null, null, null]);
  for (const l of w.links) {
    const at = targets.get(l.ref);
    if (at == null) continue;
    const annot = doc.context.register(doc.context.obj({ Type: 'Annot', Subtype: 'Link', Rect: l.rect, Border: [0, 0, 0], Dest: dest(at) }));
    pages[l.index].node.addAnnot(annot);
  }
  addOutline(doc, bookmarks.filter((b) => targets.has(b.ref)), (ref) => targets.get(ref), dest);
  return doc.save();
}

/** The label at the foot of a document's page: on a white strip, so it reads on a dark scan, and the right way up
 *  however the page is rotated. */
function footOf(pg: PDFPage, text: string, font: PDFFont) {
  const box = pg.getCropBox();
  const rot = ((pg.getRotation().angle % 360) + 360) % 360;
  const vw = rot === 90 || rot === 270 ? box.height : box.width; // width as the page is seen
  const size = 7; const pad = 3; const h = size + 2 * pad;
  let t = text;
  while (t.length > 20 && font.widthOfTextAtSize(t, size) > vw - 24) t = `${t.slice(0, -2)}…`;
  const tw = font.widthOfTextAtSize(t, size);
  // Seen-space (vx, vy) to the page's own space.
  const at = (vx: number, vy: number) => {
    switch (rot) {
      case 90: return { x: box.x + box.width - vy, y: box.y + vx };
      case 180: return { x: box.x + box.width - vx, y: box.y + box.height - vy };
      case 270: return { x: box.x + vy, y: box.y + box.height - vx };
      default: return { x: box.x + vx, y: box.y + vy };
    }
  };
  const r = at(12 - pad, 2);
  pg.drawRectangle({ ...r, width: tw + 2 * pad, height: h, color: rgb(1, 1, 1), opacity: 0.9, rotate: degrees(rot) });
  pg.drawText(t, { ...at(12, 2 + pad + 1), size, font, color: rgb(0.2, 0.2, 0.25), rotate: degrees(rot) });
}

type Mark = { title: string; ref: string; kids?: Mark[] };
/** PDF bookmarks: sections open at the top level, their items and documents folded under them. */
function addOutline(doc: PDFDocument, marks: Mark[], pageOf: (ref: string) => number | undefined, dest: (k: number) => any) {
  const c = doc.context;
  const root = c.nextRef();
  const build = (list: Mark[], parent: PDFRef) => {
    const ok = list.filter((m) => pageOf(m.ref) != null);
    const refs = ok.map(() => c.nextRef());
    ok.forEach((m, k) => {
      const dict = c.obj({ Title: PDFHexString.fromText(m.title), Parent: parent, Dest: dest(pageOf(m.ref)!) }) as PDFDict;
      if (k > 0) dict.set(PDFName.of('Prev'), refs[k - 1]);
      if (k < ok.length - 1) dict.set(PDFName.of('Next'), refs[k + 1]);
      const kids = build(m.kids ?? [], refs[k]);
      if (kids) { dict.set(PDFName.of('First'), kids.first); dict.set(PDFName.of('Last'), kids.last); dict.set(PDFName.of('Count'), c.obj(-kids.count)); }
      c.assign(refs[k], dict);
    });
    return ok.length ? { first: refs[0], last: refs[refs.length - 1], count: ok.length } : null;
  };
  const top = build(marks, root);
  if (!top) return;
  c.assign(root, c.obj({ Type: 'Outlines', First: top.first, Last: top.last, Count: top.count }));
  doc.catalog.set(PDFName.of('Outlines'), root);
  doc.catalog.set(PDFName.of('PageMode'), PDFName.of('UseOutlines'));
}
