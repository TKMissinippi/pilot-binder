import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { PDFDocument, PDFName, PDFDict, PDFArray, PDFHexString, PDFString, type PDFRef } from 'pdf-lib';
import { testApp } from './helpers/app.js';
import { createRecord, decideRecord } from '../src/lib/records.js';
import { buildAuditPack, validity } from '../src/lib/auditpack.js';
import { samplePdf } from '../src/demo/sampleDocs.js';
import type { Actor } from '../src/security/permissions.js';

type Mark = { title: string; page: number; kids: Mark[] };
async function bookmarks(bytes: Uint8Array) {
  const pdf = await PDFDocument.load(bytes);
  const pages = pdf.getPages().map((p) => p.ref.toString());
  const walk = (ref: PDFRef | undefined): Mark[] => {
    const out: Mark[] = [];
    while (ref) {
      const n = pdf.context.lookup(ref, PDFDict);
      const t = n.lookup(PDFName.of('Title')) as PDFHexString | PDFString;
      const dest = n.lookup(PDFName.of('Dest'), PDFArray);
      out.push({ title: t.decodeText(), page: pages.indexOf(dest.get(0).toString()), kids: walk(n.get(PDFName.of('First')) as PDFRef | undefined) });
      ref = n.get(PDFName.of('Next')) as PDFRef | undefined;
    }
    return out;
  };
  const root = pdf.catalog.lookup(PDFName.of('Outlines'), PDFDict);
  return { marks: walk(root.get(PDFName.of('First')) as PDFRef), pageCount: pages.length };
}

async function textOf(pdf: Uint8Array) {
  const doc = await pdfjs.getDocument({ data: new Uint8Array(pdf), verbosity: 0 } as any).promise;
  const out: string[] = [];
  for (let n = 1; n <= doc.numPages; n++) out.push((await (await doc.getPage(n)).getTextContent()).items.map((i: any) => i.str).join(' '));
  await doc.loadingTask.destroy();
  return out.join('\n');
}

describe('how long a record was valid', () => {
  it('reads the span between completion and expiry', () => {
    expect(validity('2024-03-01', '2025-03-01')).toBe('12 months');
    expect(validity('2024-03-15', '2025-03-31')).toBe('12 months, to end of month');
    expect(validity('2024-03-15', '2026-04-30')).toBe('25 months, to end of month');
    expect(validity('2024-03-15', '2025-03-20')).toBe('12 months, 5 days');
    expect(validity('2024-03-01', '2024-03-20')).toBe('19 days');
    expect(validity('2024-03-01', null)).toBe('No expiry');
    expect(validity(null, null)).toBe('—');
  });
});

describe('audit pack follows the binder', () => {
  let t: Awaited<ReturnType<typeof testApp>>;
  let pid: number; let actor: Actor;
  beforeAll(async () => {
    t = await testApp();
    const admin = t.addUser('admin@x.ca', 'admin');
    const chief = t.addUser('chief@x.ca', 'chief_pilot');
    actor = { id: admin, role: 'admin', roles: ['admin'], fleets: [], pilotId: null, name: 'admin' } as Actor;
    ({ pid } = t.addPilot('Pat One', ['BE20 Captain']));
    const ppc = t.addItem('PPC', { section: '15' });
    const casap = t.addItem('CASAP', { section: '02' });
    const old = t.addItem('Old course', { section: '01' });
    t.db.prepare("INSERT INTO assignments (pilot_id, item_id, status, assigned_at) VALUES (?, ?, 'active', 'x'), (?, ?, 'active', 'x'), (?, ?, 'active', 'x')").run(pid, ppc, pid, casap, pid, old);
    // The company's layout puts section 15 before 02 (and 01 after both).
    t.db.prepare("UPDATE sections SET sort = CASE num WHEN '15' THEN 1 WHEN '02' THEN 2 WHEN '01' THEN 3 ELSE NULL END").run();
    const sec = (num: string) => (t.db.prepare('SELECT id FROM sections WHERE num = ?').get(num) as { id: number }).id;
    const file = async (itemId: number, num: string, completedOn: string, approve = true) => {
      const r = createRecord(t.db, t.ctx.key, { pilotId: pid, itemId, completedOn }, admin);
      if (approve) decideRecord(t.db, r.id, chief, true);
      const data = await samplePdf({ item: `item ${itemId}`, pilot: 'Pat One', rule: 'recurrent', issued: completedOn, expires: null, seed: r.id });
      const d = t.ctx.docs.stage({ pilotId: pid, sectionId: sec(num), filename: `${itemId} ${completedOn}.pdf`, data, uploadedBy: admin });
      t.db.prepare('UPDATE records SET document_id = ? WHERE id = ?').run(d.id, r.id);
    };
    // Entered out of order (paperwork filed late): versions 1, 2, 3 are 2024, 2022, 2023.
    await file(ppc, '15', '2024-03-01');
    await file(ppc, '15', '2022-03-01');
    await file(ppc, '15', '2023-03-01');
    await file(ppc, '15', '2025-03-01', false); // sent, waiting for approval
    await file(casap, '02', '2025-06-01');
    await file(old, '01', '2024-01-10');
    t.db.prepare("UPDATE assignments SET status = 'archived', archived_at = '2026-09-01T00:00:00Z', reason = 'Tags changed' WHERE pilot_id = ? AND item_id = ?").run(pid, old);
    const letter = await samplePdf({ item: 'letter', pilot: 'Pat One', rule: 'initial', issued: null, expires: null, seed: 9 });
    t.ctx.docs.stage({ pilotId: pid, sectionId: sec('02'), filename: 'Letter.pdf', data: letter, uploadedBy: admin });
    await t.ctx.docs.flushPending();
  });
  afterAll(async () => { await t.close(); });

  it('puts sections in the binder order, each item with its current document first and older ones newest first', async () => {
    const { marks } = await bookmarks(await buildAuditPack(t.ctx, pid, { withDocuments: true, generatedBy: 'admin', actor, history: true }));
    expect(marks.map((m) => m.title)).toEqual(['Cover and pilot summary', 'Contents', '15 BE20 Flight Training', '02 AOSH', 'Archive (no longer required)', 'Audit trail']);
    const ppc = marks[2].kids.find((k) => k.title === 'PPC')!;
    expect(ppc.kids.map((k) => k.title.replace(/, expires.*/, ''))).toEqual([
      'Current, completed Mar 1, 2024', 'Waiting for approval, completed Mar 1, 2025', 'Older version, completed Mar 1, 2023', 'Older version, completed Mar 1, 2022',
    ]);
    // The pages run in that order, after the item's own page, and every section's divider comes before its items.
    const order = [marks[2].page, ppc.page, ...ppc.kids.map((k) => k.page), marks[3].page];
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(new Set(order).size).toBe(order.length);
    // A document filed to the section with no record comes after its items; the archived course is in the Archive.
    expect(marks[3].kids.map((k) => k.title)).toEqual(['CASAP', 'Other documents']);
    expect(marks[3].kids[1].kids.map((k) => k.title)).toEqual(['Letter.pdf']);
    expect(marks[4].kids.map((k) => k.title)).toEqual(['Old course']);
    expect(marks[4].kids[0].kids[0].title).toMatch(/^Last on file, completed Jan 10, 2024/);
  });

  it('by default shows only what is current: no earlier versions, no Archive, no audit trail', async () => {
    const { marks } = await bookmarks(await buildAuditPack(t.ctx, pid, { withDocuments: true, generatedBy: 'admin', actor }));
    expect(marks.map((m) => m.title)).toEqual(['Cover and pilot summary', 'Contents', '15 BE20 Flight Training', '02 AOSH']);
    const ppc = marks[2].kids.find((k) => k.title === 'PPC')!;
    expect(ppc.kids.map((k) => k.title.replace(/, expires.*/, ''))).toEqual(['Current, completed Mar 1, 2024']);
    expect(marks[3].kids.map((k) => k.title)).toEqual(['CASAP', 'Other documents']);
    const full = await bookmarks(await buildAuditPack(t.ctx, pid, { withDocuments: true, generatedBy: 'admin', actor, history: true }));
    const current = await bookmarks(await buildAuditPack(t.ctx, pid, { withDocuments: true, generatedBy: 'admin', actor }));
    expect(current.pageCount).toBeLessThan(full.pageCount);
  });

  it('lists the dates and validity of every earlier record in the standard pack, without their documents', async () => {
    const pack = await buildAuditPack(t.ctx, pid, { withDocuments: true, generatedBy: 'admin', actor });
    const text = (await textOf(pack)).replace(/\s+/g, ' ');
    expect(text).toContain('Earlier records (2), newest first');
    // Newest first: 2023 (replaced by the 2024 record), then 2022 (replaced by 2023). Neither the record waiting for
    // approval nor the current one is listed as earlier.
    const at = text.indexOf('Earlier records (2)');
    const t23 = text.indexOf('Mar 1, 2023', at); const t22 = text.indexOf('Mar 1, 2022', at);
    expect(t23).toBeGreaterThan(at); expect(t22).toBeGreaterThan(t23);
    expect(text.slice(at, at + 2000)).not.toContain('Mar 1, 2025');
    // Items with one record have no trail; the earlier documents stay out.
    expect(text.match(/Earlier records \(/g)).toHaveLength(1);
    const { marks } = await bookmarks(pack);
    expect(marks[2].kids.find((k) => k.title === 'PPC')!.kids).toHaveLength(1);
  });

  it('without the documents keeps the same order and leaves the documents out', async () => {
    const withDocs = await bookmarks(await buildAuditPack(t.ctx, pid, { withDocuments: true, generatedBy: 'admin', actor, history: true }));
    const none = await bookmarks(await buildAuditPack(t.ctx, pid, { withDocuments: false, generatedBy: 'admin', actor, history: true }));
    expect(none.marks.map((m) => m.title)).toEqual(['Cover and pilot summary', 'Contents', '15 BE20 Flight Training', '02 AOSH', 'Archive (no longer required)', 'Audit trail']);
    expect(none.marks.flatMap((m) => m.kids.flatMap((k) => k.kids))).toEqual([]);
    expect(none.pageCount).toBeLessThan(withDocs.pageCount - 6);
  });
});
