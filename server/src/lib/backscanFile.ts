// Back-scanning, part 2: confirming the split and filing each document from a scanned paper binder.
//
// - setParts(): the administrator's corrections to the proposed split (move pages between documents, split, join,
//   put back a page that was taken for blank, change the pilot or section). Filed documents are never touched.
// - suggestionsFor(): what each document looks like and the dates printed on it (suggest.ts), from the page text
//   read when the scan came in, so nothing is read twice.
// - filePart(): the document's pages are copied out of the scan into a PDF of their own and stored like any upload
//   (encrypted, SharePoint), with the text already read. With a training item it also becomes a record, marked as
//   from the paper binder, that waits in the approval queue like any other: the dates are pre-filled from what was
//   read, and a second person (never the one who filed it) checks them against the page before it counts. An older
//   record than one already on file goes in as history when approved, never in front.
// - When every document of a scan is filed or skipped, the scan is finished. Its file (and the page pictures and text)
//   is kept for KEEP_DAYS more, so a skip made by mistake can still be undone, then purgeFinished() deletes it.
import { PDFDocument } from 'pdf-lib';
import type { DB } from '../db/db.js';
import { nowIso } from '../db/db.js';
import type { Documents } from './documents.js';
import type { DocText, PageText } from './doctext.js';
import { saveText } from './doctext.js';
import { suggest, bestPilot, bestItem, linesOf, type Suggestions } from './suggest.js';
import { createRecord, previewExpiry, RecordError } from './records.js';
import { safeName } from '../storage/types.js';
import { unpackText, pageOrder, parseDuplex, type BatchFiles } from './backscan.js';

export class BackscanError extends Error { statusCode = 400; }

/** Days a finished scan's file is kept before it is deleted (a skip can be undone until then). */
export const KEEP_DAYS = 7;
const DAY = 86_400_000;
/** When a finished scan's file goes, or null when the scan is not finished or its file is already gone. */
export function keptUntil(files: BatchFiles, b: { id: number; state: string; done_at?: string | null }): string | null {
  if (b.state !== 'done' || !b.done_at || !files.has(b.id)) return null;
  return new Date(Date.parse(b.done_at) + KEEP_DAYS * DAY).toISOString();
}

export interface PartInput { pages: number[]; pilotId: number | null; sectionId: number | null }
interface PartRow { id: number; batch_id: number; seq: number; pages: string; pilot_id: number | null; section_id: number | null; state: string }

const SEPARATORS = new Set(['pilot', 'section', 'break']);

/** Replaces the proposed (not yet filed or skipped) documents of a scan with the administrator's version. */
export function setParts(db: DB, batchId: number, parts: PartInput[]) {
  const batch = db.prepare('SELECT state, pages FROM backscan_batches WHERE id = ?').get(batchId) as { state: string; pages: number } | undefined;
  if (!batch) throw new BackscanError('No such back-scan');
  if (batch.state !== 'ready') throw new BackscanError(batch.state === 'reading' ? 'The scan is still being read.' : 'This scan is finished.');
  const kinds = new Map((db.prepare('SELECT n, kind FROM backscan_pages WHERE batch_id = ?').all(batchId) as { n: number; kind: string }[]).map((r) => [r.n, r.kind]));
  const taken = new Set((db.prepare("SELECT pages FROM backscan_parts WHERE batch_id = ? AND state <> 'proposed'").all(batchId) as { pages: string }[]).flatMap((r) => JSON.parse(r.pages) as number[]));
  const seen = new Set<number>();
  const pilotOk = db.prepare('SELECT 1 FROM pilots WHERE id = ?');
  const sectionOk = db.prepare('SELECT 1 FROM sections WHERE id = ?');
  for (const p of parts) {
    if (!p.pages.length) throw new BackscanError('A document needs at least one page.');
    for (const n of p.pages) {
      if (!kinds.has(n)) throw new BackscanError(`There is no page ${n} in this scan.`);
      if (SEPARATORS.has(kinds.get(n)!)) throw new BackscanError(`Page ${n} is a separator sheet.`);
      if (taken.has(n)) throw new BackscanError(`Page ${n} is already filed or skipped.`);
      if (seen.has(n)) throw new BackscanError(`Page ${n} is in two documents.`);
      seen.add(n);
    }
    if (p.pilotId != null && !pilotOk.get(p.pilotId)) throw new BackscanError('No such pilot');
    if (p.sectionId != null && !sectionOk.get(p.sectionId)) throw new BackscanError('No such section');
  }
  db.transaction(() => {
    db.prepare("DELETE FROM backscan_parts WHERE batch_id = ? AND state = 'proposed'").run(batchId);
    const base = (db.prepare('SELECT COALESCE(MAX(seq), 0) s FROM backscan_parts WHERE batch_id = ?').get(batchId) as { s: number }).s;
    const ins = db.prepare("INSERT INTO backscan_parts (batch_id, seq, pages, pilot_id, section_id, state) VALUES (?,?,?,?,?,'proposed')");
    parts.forEach((p, i) => ins.run(batchId, base + i + 1, JSON.stringify(p.pages), p.pilotId, p.sectionId));
  })();
}

/** The text of a document's pages, as read when the scan came in. */
export function partText(db: DB, key: Buffer, batchId: number, pages: number[]): DocText {
  const get = db.prepare('SELECT text_enc, confidence FROM backscan_pages WHERE batch_id = ? AND n = ?');
  const conf: number[] = [];
  const out: PageText[] = pages.map((n) => {
    const r = get.get(batchId, n) as { text_enc: string | null; confidence: number | null } | undefined;
    if (r?.confidence != null) conf.push(r.confidence);
    return r?.text_enc ? unpackText(key, r.text_enc) : { w: 612, h: 792, source: 'none', words: [] };
  });
  return { pages: out, confidence: conf.length ? conf.reduce((a, b) => a + b, 0) / conf.length : null };
}

/** What a document looks like (among the pilot's own items, if the pilot is known) and the dates printed on it. With no
 *  pilot sheet before it, the pilot is read from the name printed on it (an active pilot's full name), and their items
 *  are then the ones tried.
 *  sectionId: the section its section sheet put it in. Items kept in that section are tried first; an item from
 *  another section is only a hint (never picked for you), since picking it would file the paper outside the section
 *  it was sorted into. */
export function suggestionsFor(db: DB, key: Buffer, batchId: number, pages: number[], pilotId: number | null, today: string, sectionId: number | null = null): Suggestions & { sectionId: number | null; otherSection?: boolean; sectionByName?: boolean; pilot: { id: number; name: string } | null } {
  type Row = { id: number; name: string; section_id: number };
  const text = partText(db, key, batchId, pages);
  const pilot = pilotId == null ? bestPilot(text, db.prepare("SELECT id, name FROM pilots WHERE status = 'active'").all() as { id: number; name: string }[]) : null;
  const who = pilotId ?? pilot?.id ?? null;
  const own = (status: string) => db.prepare('SELECT i.id, i.name, i.section_id FROM assignments a JOIN training_items i ON i.id = a.item_id WHERE a.pilot_id = ? AND a.status = ?').all(who, status) as Row[];
  const pools: { rows: Row[]; archived: boolean; other: boolean }[] = [];
  const add = (rows: Row[], archived: boolean) => {
    if (sectionId == null) { pools.push({ rows, archived, other: false }); return; }
    pools.push({ rows: rows.filter((r) => r.section_id === sectionId), archived, other: false });
    pools.push({ rows: rows.filter((r) => r.section_id !== sectionId), archived, other: true });
  };
  add(who != null ? own('active') : db.prepare('SELECT id, name, section_id FROM training_items').all() as Row[], false);
  // Old paper from a position the pilot no longer holds (King Air papers after a move to the C550) still files, onto the
  // item kept on file. Their current items are tried first.
  if (who != null) add(own('archived'), true);
  pools.sort((a, b) => Number(a.other) - Number(b.other)); // the sheet's section first, current then kept on file
  let first: Suggestions | null = null;
  for (const pool of pools) {
    const s = suggest(text, pool.rows, today);
    first ??= s;
    if (!s.item) continue;
    const item = { ...s.item, ...(pool.archived ? { noLongerRequired: true } : {}), ...(pool.other ? { sure: false } : {}) };
    return { ...s, item, sectionId: pool.rows.find((i) => i.id === s.item!.id)!.section_id, ...(pool.other ? { otherSection: true } : {}), pilot };
  }
  // No item looks like it. With no section sheet either, a section whose own name is printed on it as a heading
  // ("DANGEROUS GOODS" on a certificate) is suggested, so paper scanned with no sheets still lands near its place.
  let byName: number | null = null;
  if (sectionId == null) byName = sectionByName(db, text);
  return { ...(first ?? suggest(text, [], today)), item: null, sectionId: byName, ...(byName != null ? { sectionByName: true } : {}), pilot };
}

/** The binder section whose name is printed on the document as a heading would be, when exactly one is. */
export function sectionByName(db: DB, text: DocText): number | null {
  const hit = bestItem(text, db.prepare('SELECT id, name FROM sections').all() as { id: number; name: string }[]);
  return hit?.sure ? hit.id : null;
}

/** How many lines from the top of a page a heading is looked for in. */
const HEADING_LINES = 6;
const PAGE_OF = /\bpage\s*(\d{1,3})\s*(?:of|de|sur|\/)\s*(\d{1,3})\b/i;

/** Pages where a new document seems to start, for a stack scanned with no separator sheets, each with the reason in
 *  plain words: a heading that reads like a training item or a binder section, "page 1 of 3", a different pilot's
 *  name from the page before, or paper of a different size. Only a hint, shown to be accepted or not: nothing is
 *  split by it. A page that says "page 2 of 3" (or later) is never one. */
export function likelyStarts(db: DB, key: Buffer, batchId: number): { n: number; why: string }[] {
  const batch = db.prepare('SELECT pages AS total, duplex FROM backscan_batches WHERE id = ?').get(batchId) as { total: number | null; duplex: string | null } | undefined;
  if (!batch) return [];
  const rows = db.prepare('SELECT n, kind, text_enc FROM backscan_pages WHERE batch_id = ? ORDER BY n').all(batchId) as { n: number; kind: string; text_enc: string | null }[];
  const byN = new Map(rows.map((r) => [r.n, r]));
  const total = Math.max(batch.total ?? 0, rows.length ? rows[rows.length - 1].n : 0);
  const names = [
    ...(db.prepare('SELECT id, name FROM training_items WHERE active = 1').all() as { id: number; name: string }[]),
    ...(db.prepare('SELECT -id AS id, name FROM sections').all() as { id: number; name: string }[]),
  ];
  const pilots = db.prepare("SELECT id, name FROM pilots WHERE status = 'active'").all() as { id: number; name: string }[];
  const out: { n: number; why: string }[] = [];
  type Prev = { w: number; h: number; pilotId: number | null; heading: number | null };
  let prev = null as Prev | null;
  let first = true;
  for (const n of pageOrder(total, parseDuplex(batch.duplex))) {
    const r = byN.get(n);
    if (!r) continue;
    if (SEPARATORS.has(r.kind)) { prev = null; first = true; continue; } // the page after a sheet starts one anyway
    if (r.kind !== 'content' || !r.text_enc) continue;
    const t = unpackText(key, r.text_enc);
    const lines = linesOf({ pages: [t], confidence: null });
    const pilot = bestPilot({ pages: [t], confidence: null }, pilots);
    const pageOf = PAGE_OF.exec(lines.join(' '));
    let why: string | null = null;
    let heading: number | null = null;
    if (pageOf && +pageOf[1] > 1 && +pageOf[1] <= +pageOf[2]) why = null; // a later page of something
    else {
      if (pageOf && +pageOf[1] === 1 && +pageOf[2] > 1) why = `It says “page 1 of ${+pageOf[2]}”`;
      if (!why) {
        // The top of the page only, each line as a word of its own, so the name must read as a heading there.
        const top = { ...t, words: lines.slice(0, HEADING_LINES).map((line, i) => ({ t: line, x: 0, y: 10_000 - i * 20, w: 100, h: 10 })) } as PageText;
        const hit = bestItem({ pages: [top], confidence: null }, names);
        heading = hit?.sure ? hit.id : null;
        // The same heading as the page before is a form that prints its name on every page, not a new document.
        if (hit?.sure && heading !== prev?.heading) why = `Its heading reads “${hit.name}”`;
      }
      if (!why && pilot && prev?.pilotId != null && pilot.id !== prev.pilotId) why = `A different name is on it: ${pilot.name}`;
      if (!why && prev && (Math.abs(t.w - prev.w) > 20 || Math.abs(t.h - prev.h) > 20)) why = 'The paper is a different size from the page before';
    }
    if (why && !first) out.push({ n, why });
    first = false;
    prev = { w: t.w, h: t.h, pilotId: pilot?.id ?? prev?.pilotId ?? null, heading: heading ?? (pageOf && +pageOf[1] > 1 ? prev?.heading ?? null : null) };
  }
  return out;
}

// The scan is loaded once and kept for a little while, since documents are usually filed one after another.
// Kept by the file's own fingerprint as well as the scan's number: a scan thrown away and another uploaded straight
// after can get the same number, and must never be given the first one's pages.
let cached: { id: number; sha: string; doc: PDFDocument; at: number } | null = null;
async function scanPdf(files: BatchFiles, id: number, sha: string): Promise<PDFDocument> {
  if (cached?.id === id && cached.sha === sha) { cached.at = Date.now(); return cached.doc; }
  cached = null;
  const doc = await PDFDocument.load(files.read(id, sha), { updateMetadata: false });
  cached = { id, sha, doc, at: Date.now() };
  const t = setInterval(() => { if (!cached || Date.now() - cached.at > 120_000) { if (cached?.id === id) cached = null; clearInterval(t); } }, 30_000);
  t.unref();
  return doc;
}

/** The pages of one document, copied out of the scan into a PDF of their own. */
export async function partPdf(db: DB, files: BatchFiles, batchId: number, pages: number[]): Promise<Buffer> {
  const b = db.prepare('SELECT sha256 FROM backscan_batches WHERE id = ?').get(batchId) as { sha256: string };
  const src = await scanPdf(files, batchId, b.sha256);
  const out = await PDFDocument.create();
  out.setCreator('PTR (from the paper binder)');
  for (const p of await out.copyPages(src, pages.map((n) => n - 1))) out.addPage(p);
  return Buffer.from(await out.save());
}

export interface FileInput { pilotId: number; sectionId?: number | null; itemId?: number | null; completedOn?: string | null; expiresOn?: string | null }

/** Files one document: stored like an upload and, with an item, recorded as from the paper binder. */
/** onFiled runs inside the transaction that files it, for the caller's audit entry: both are saved, or neither. */
export async function filePart(deps: { db: DB; key: Buffer; docs: Documents; files: BatchFiles }, partId: number, f: FileInput, actor: { id: number; name: string },
  onFiled?: (r: { documentId: number; recordId: number | null; status: string | null; batchDone: boolean }) => void) {
  const { db, key, docs, files } = deps;
  const part = db.prepare('SELECT * FROM backscan_parts WHERE id = ?').get(partId) as PartRow | undefined;
  if (!part) throw new BackscanError('No such document');
  if (part.state !== 'proposed') throw new BackscanError(part.state === 'filed' ? 'This document is already filed.' : 'This document was skipped.');
  const batch = db.prepare('SELECT id, state FROM backscan_batches WHERE id = ?').get(part.batch_id) as { id: number; state: string };
  if (batch.state !== 'ready') throw new BackscanError('The scan is still being read.');
  const pilot = db.prepare('SELECT id, status FROM pilots WHERE id = ?').get(f.pilotId) as { id: number; status: string } | undefined;
  if (!pilot) throw new BackscanError('No such pilot');
  if (pilot.status !== 'active') throw new BackscanError('This pilot is offboarded. Reinstate them first to file their paper records.');
  let sectionId = f.sectionId ?? null;
  let itemName: string | null = null;
  if (f.itemId != null) {
    const item = db.prepare('SELECT name, section_id FROM training_items WHERE id = ?').get(f.itemId) as { name: string; section_id: number } | undefined;
    if (!item) throw new BackscanError('No such training item');
    sectionId = item.section_id;
    itemName = item.name;
  } else if (sectionId != null && !db.prepare('SELECT 1 FROM sections WHERE id = ?').get(sectionId)) throw new BackscanError('No such section');
  const pages = JSON.parse(part.pages) as number[];
  const text = partText(db, key, part.batch_id, pages);
  const pdf = await partPdf(db, files, part.batch_id, pages);
  const section = sectionId ? (db.prepare('SELECT num, name FROM sections WHERE id = ?').get(sectionId) as { num: string; name: string }) : null;
  const filename = safeName(`${itemName ?? (section ? `${section.num} ${section.name}` : 'Document')} - paper binder.pdf`);
  const where = `back-scan ${part.batch_id}, page${pages.length > 1 ? 's' : ''} ${pages.length > 2 ? `${pages[0]}-${pages[pages.length - 1]}` : pages.join(', ')}`;

  // Check the record first, so a refused date leaves no stray document behind.
  if (f.itemId != null) previewExpiry(db, key, { pilotId: f.pilotId, itemId: f.itemId, completedOn: f.completedOn ?? null, documentExpiry: f.expiresOn ?? null });
  const res = db.transaction(() => {
    const doc = docs.stage({ pilotId: f.pilotId, sectionId, filename, data: pdf, uploadedBy: actor.id });
    saveText(db, key, doc.id, text); // already read: the background reader skips it
    let recordId: number | null = null;
    let status: string | null = null;
    if (f.itemId != null) {
      const rec = createRecord(db, key, { pilotId: f.pilotId, itemId: f.itemId, completedOn: f.completedOn ?? null, documentExpiry: f.expiresOn ?? null, documentId: doc.id, note: `From the paper binder (${where})` }, actor.id);
      db.prepare("UPDATE records SET source = 'paper' WHERE id = ?").run(rec.id);
      // Waits for a second person in the approval queue, like a scan sent from the phone.
      status = 'pending';
      recordId = rec.id;
    }
    db.prepare(`UPDATE backscan_parts SET state = 'filed', pilot_id = ?, section_id = ?, item_id = ?, completed_on = ?, expires_on = ?, document_id = ?, record_id = ?, decided_by = ?, decided_at = ? WHERE id = ?`)
      .run(f.pilotId, sectionId, f.itemId ?? null, f.completedOn ?? null, f.expiresOn ?? null, doc.id, recordId, actor.id, nowIso(), partId);
    const out = { documentId: doc.id, recordId, status, batchDone: finishIfDone(db, part.batch_id) };
    onFiled?.(out);
    return out;
  })();
  return res;
}

export function skipPart(db: DB, files: BatchFiles, partId: number, actorId: number, skip: boolean) {
  const part = db.prepare('SELECT batch_id, state FROM backscan_parts WHERE id = ?').get(partId) as { batch_id: number; state: string } | undefined;
  if (!part) throw new BackscanError('No such document');
  if (part.state === 'filed') throw new BackscanError('This document is already filed.');
  const batch = db.prepare('SELECT id, state, done_at FROM backscan_batches WHERE id = ?').get(part.batch_id) as { id: number; state: string; done_at: string | null };
  if (batch.state === 'reading') throw new BackscanError('The scan is still being read.');
  // Undoing a skip on a finished scan opens it again, while its file is still kept.
  const reopen = !skip && batch.state === 'done';
  if (reopen && !keptUntil(files, batch)) throw new BackscanError(`This scan finished more than ${KEEP_DAYS} days ago and its file is deleted. Scan the paper again.`);
  const batchDone = db.transaction(() => {
    db.prepare('UPDATE backscan_parts SET state = ?, decided_by = ?, decided_at = ? WHERE id = ?').run(skip ? 'skipped' : 'proposed', skip ? actorId : null, skip ? nowIso() : null, partId);
    if (reopen) db.prepare("UPDATE backscan_batches SET state = 'ready', done_at = NULL WHERE id = ?").run(part.batch_id);
    return skip ? finishIfDone(db, part.batch_id) : false;
  })();
  return { batch_id: part.batch_id, batchDone };
}

/** Once every document is filed or skipped, the scan is finished. Its file stays for KEEP_DAYS (see purgeFinished). */
function finishIfDone(db: DB, batchId: number): boolean {
  const left = (db.prepare("SELECT COUNT(*) n FROM backscan_parts WHERE batch_id = ? AND state = 'proposed'").get(batchId) as { n: number }).n;
  if (left > 0) return false;
  db.prepare("UPDATE backscan_batches SET state = 'done', done_at = ? WHERE id = ?").run(nowIso(), batchId);
  return true;
}

/** Deletes the files, page pictures and page text of scans finished more than KEEP_DAYS ago (the pages live on as
 *  filed documents). Safe to run often: a scan already purged is skipped. Returns how many were purged. */
export function purgeFinished(db: DB, files: BatchFiles, now = Date.now()): number {
  const cutoff = new Date(now - KEEP_DAYS * DAY).toISOString();
  const old = db.prepare("SELECT id FROM backscan_batches WHERE state = 'done' AND done_at IS NOT NULL AND done_at < ?").all(cutoff) as { id: number }[];
  let n = 0;
  for (const { id } of old) {
    const left = (db.prepare('SELECT COUNT(*) n FROM backscan_pages WHERE batch_id = ? AND (thumb_enc IS NOT NULL OR text_enc IS NOT NULL)').get(id) as { n: number }).n;
    if (!left && !files.has(id)) continue;
    db.prepare('UPDATE backscan_pages SET thumb_enc = NULL, text_enc = NULL WHERE batch_id = ?').run(id);
    if (cached?.id === id) cached = null;
    files.remove(id);
    n++;
  }
  return n;
}

export { RecordError };
