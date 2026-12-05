// Audit pack PDF for one pilot: cover with the audit-log check, the binder by PTR section, the full history
// of every item (initial and each recurrent, who entered and who approved), the pilot's audit trail, and the
// documents themselves appended. Built with pdf-lib, no external tools.
import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from 'pdf-lib';
import type { AppContext } from '../context.js';
import type { Actor } from '../security/permissions.js';
import { binderFor, ruleLabel } from './binder.js';
import { verifyAuditChain } from '../security/audit.js';
import { fmt, today } from '../rules/dates.js';
import { loadTagGraph, directTagIds, pilotEffectiveTags, positionsOf } from './tags.js';
import { getSettings } from './settings.js';
import { mayOpenDocument } from './formFlow.js';
import { brandFor, drawBrand, embedLogo, localStamp } from './branding.js';
import { auditSentence } from './auditText.js';

const A4 = { w: 595.28, h: 841.89 };
const M = 42;
const EXTRA = new Set('–—‘’“”•…€'.split(''));
const clean = (s: unknown) => String(s ?? '').normalize('NFC').split('').map((c) => (c.charCodeAt(0) < 256 && c.charCodeAt(0) >= 32) || EXTRA.has(c) ? c : c === '\n' ? ' ' : '?').join('');
const d = (s?: string | null) => (s ? fmt(s.slice(0, 10)) : '—');
const STATUS: Record<string, string> = { expired: 'Expired', due30: 'Due within 30 days', due60: 'Due within 60 days', due90: 'Due within 90 days', current: 'Current', on_file: 'On file', confirm: 'Rule to confirm', missing: 'Missing', pending: 'Pending approval', na: 'Not applicable' };

class Writer {
  page!: PDFPage; y = 0; pages = 0;
  constructor(public doc: PDFDocument, public font: PDFFont, public bold: PDFFont, public footer: string) { this.newPage(); }
  newPage() {
    this.page = this.doc.addPage([A4.w, A4.h]);
    this.pages++;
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
  text(t: string, o: { size?: number; bold?: boolean; color?: [number, number, number]; gap?: number } = {}) {
    const size = o.size ?? 9; const font = o.bold ? this.bold : this.font;
    for (const l of this.wrap(t, size, A4.w - 2 * M, font)) {
      this.need(size + 3);
      this.page.drawText(l, { x: M, y: this.y - size, size, font, color: rgb(...(o.color ?? [0.1, 0.1, 0.12])) });
      this.y -= size + 3;
    }
    this.y -= o.gap ?? 2;
  }
  table(cols: { h: string; w: number }[], rows: string[][], size = 7.5) {
    const total = cols.reduce((n, c) => n + c.w, 0); const scale = (A4.w - 2 * M) / total;
    const ws = cols.map((c) => c.w * scale);
    const drawRow = (cells: string[], header: boolean) => {
      const wrapped = cells.map((c, i) => this.wrap(c, size, ws[i] - 4, header ? this.bold : this.font));
      const h = Math.max(...wrapped.map((l) => l.length)) * (size + 2) + 4;
      if (this.y - h < 40) { this.newPage(); if (!header) drawRow(cols.map((c) => c.h), true); }
      if (header) this.page.drawRectangle({ x: M, y: this.y - h, width: A4.w - 2 * M, height: h, color: rgb(0.93, 0.94, 0.96) });
      let x = M;
      wrapped.forEach((lines, i) => {
        lines.forEach((l, j) => this.page.drawText(l, { x: x + 2, y: this.y - 2 - (j + 1) * (size + 2) + 2, size, font: header ? this.bold : this.font, color: rgb(0.1, 0.1, 0.12) }));
        x += ws[i];
      });
      this.page.drawLine({ start: { x: M, y: this.y - h }, end: { x: A4.w - M, y: this.y - h }, thickness: 0.3, color: rgb(0.8, 0.8, 0.82) });
      this.y -= h;
    };
    drawRow(cols.map((c) => c.h), true);
    for (const r of rows) drawRow(r, false);
    this.y -= 8;
  }
}

export async function buildAuditPack(ctx: AppContext, pilotId: number, o: { withDocuments: boolean; generatedBy: string; actor: Actor }) {
  const { db } = ctx;
  const p = db.prepare('SELECT * FROM pilots WHERE id = ?').get(pilotId) as any;
  const doc = await PDFDocument.create();
  doc.setTitle(`Training record – ${p.name}`); doc.setProducer('Pilot Binder'); doc.setCreationDate(new Date());
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const brand = brandFor(db, ctx.cfg?.dataDir);
  const w = new Writer(doc, font, bold, `${brand.name} · Pilot training record · ${p.name} · generated ${fmt(today())} by ${o.generatedBy}`);
  drawBrand(w.page, await embedLogo(doc, brand), brand.name, bold);
  w.y -= 34;

  const g = loadTagGraph(db);
  const given = directTagIds(db, pilotId).map((id) => g.tags.get(id)!.name).sort();
  const positions = positionsOf(g, pilotEffectiveTags(db, pilotId, g)).map((t) => t.name).sort();
  const chain = verifyAuditChain(db);
  const lastHash = (db.prepare('SELECT id, hash FROM audit_log ORDER BY id DESC LIMIT 1').get() as any) ?? { id: 0, hash: '' };
  const items = binderFor(db, pilotId).filter((i) => !(o.actor.role === 'training_captain' && i.personal));

  w.text('Pilot training record', { size: 18, bold: true, gap: 6 });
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
  w.text('Expiry dates are calculated by the binder’s rules engine and checked by a second person before they count. Each record below shows the calculation that produced its date.', { size: 8, color: [0.35, 0.35, 0.4], gap: 10 });

  // Binder by section.
  w.text('Current binder', { size: 13, bold: true, gap: 4 });
  const sections = [...new Set(items.map((i) => `${i.sectionNum} ${i.sectionName}`))];
  for (const s of sections) {
    w.need(40);
    w.text(s, { size: 10, bold: true, gap: 2 });
    w.table([{ h: 'Item', w: 3.2 }, { h: 'Rule', w: 1.8 }, { h: 'Completed', w: 1.2 }, { h: 'Expires', w: 1.2 }, { h: 'Status', w: 1.3 }, { h: 'Ver.', w: 0.5 }],
      items.filter((i) => `${i.sectionNum} ${i.sectionName}` === s).map((i) => [
        i.name + (i.assignment === 'archived' ? ' (no longer required)' : '') + (i.record?.viaAlternate ? ` (met by ${i.record.viaAlternate})` : '')
          + (i.na ? ` (not applicable: ${i.na.reason}; ${i.na.byName ?? 'an admin'}, ${d(i.na.at.slice(0, 10))})` : ''),
        ruleLabel(i.rule, i.months, i.strict), d(i.record?.completedOn), d(i.record?.expiresOn), STATUS[i.status] ?? i.status, i.record ? String(i.record.version) : '—',
      ]));
  }

  // Full history.
  w.newPage();
  w.text('Record history', { size: 13, bold: true, gap: 4 });
  w.text('Every version of every item, including superseded, rejected and corrected records.', { size: 8, color: [0.35, 0.35, 0.4], gap: 6 });
  const hist = db.prepare(`SELECT r.*, i.name AS item, i.personal, e.name AS entered, a.name AS decided FROM records r JOIN training_items i ON i.id = r.item_id
    JOIN users e ON e.id = r.entered_by LEFT JOIN users a ON a.id = r.decided_by WHERE r.pilot_id = ? ORDER BY i.name, r.id`).all(pilotId) as any[];
  const docIds: { id: number; label: string }[] = [];
  w.table([{ h: 'Item', w: 2.4 }, { h: 'Ver.', w: 0.4 }, { h: 'Completed', w: 1 }, { h: 'Expires', w: 1 }, { h: 'Status', w: 0.9 }, { h: 'Entered', w: 1.4 }, { h: 'Decided', w: 1.6 }, { h: 'How the date was set', w: 3.2 }],
    hist.filter((r) => !(o.actor.role === 'training_captain' && r.personal)).map((r) => {
      if (r.document_id && r.status !== 'rejected' && mayOpenDocument(db, ctx.policy, o.actor, r.document_id)) docIds.push({ id: r.document_id, label: `${r.item}, version ${r.version}` });
      return [r.item, String(r.version), d(r.completed_on), d(r.expires_on), r.status, `${r.entered} ${d(r.created_at)}`, r.decided ? `${r.decided} ${d(r.decided_at)}${r.self_approved ? ' (entered and approved by the same person)' : ''}${r.decision_note ? `: ${r.decision_note}` : ''}` : '—',
        [r.explanation, r.override_reason ? `Override: ${r.override_reason}` : '', r.note ? `Note: ${r.note}` : ''].filter(Boolean).join(' ')];
    }));

  // Audit trail for this pilot.
  const trail = db.prepare(`SELECT id, at, actor_label, action, entity, entity_id, detail FROM audit_log WHERE (entity = 'pilot' AND entity_id = ?)
    OR (entity IN ('record','document') AND json_valid(detail) AND json_extract(detail, '$.pilotId') = ?) ORDER BY id`).all(String(pilotId), pilotId) as any[];
  w.need(60);
  w.text('Audit trail', { size: 13, bold: true, gap: 4 });
  w.table([{ h: '#', w: 0.5 }, { h: 'When (local time)', w: 1.5 }, { h: 'What happened', w: 4 }], trail.map((t) => [String(t.id), localStamp(t.at), auditSentence(db, t)]), 7);

  // Documents.
  if (o.withDocuments && docIds.length) {
    const seen = new Set<number>();
    for (const di of docIds) {
      if (seen.has(di.id)) continue; seen.add(di.id);
      try {
        const file = await ctx.docs.read(di.id);
        if (!file) continue;
        if (file.mime === 'application/pdf') {
          const src = await PDFDocument.load(file.data, { ignoreEncryption: false });
          const sep = doc.addPage([A4.w, 60]); sep.drawText(clean(`Document: ${di.label} (${file.filename})`), { x: M, y: 25, size: 10, font: bold });
          for (const pg of await doc.copyPages(src, src.getPageIndices())) doc.addPage(pg);
        } else {
          const img = file.mime === 'image/png' ? await doc.embedPng(file.data) : await doc.embedJpg(file.data);
          const pg = doc.addPage([A4.w, A4.h]);
          pg.drawText(clean(`Document: ${di.label} (${file.filename})`), { x: M, y: A4.h - M, size: 10, font: bold });
          const s = Math.min((A4.w - 2 * M) / img.width, (A4.h - 2 * M - 30) / img.height, 1);
          pg.drawImage(img, { x: M, y: A4.h - M - 20 - img.height * s, width: img.width * s, height: img.height * s });
        }
      } catch (e) {
        const pg = doc.addPage([A4.w, 100]);
        pg.drawText(clean(`Document: ${di.label} could not be included (${(e as Error).message.slice(0, 80)}). Open it in the binder.`), { x: M, y: 50, size: 9, font });
      }
    }
  }
  return doc.save();
}
