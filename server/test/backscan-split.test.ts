// Back-scanning with no separator sheets: one stack of paper, where a new document seems to start, what each group
// of pages looks like before the split is saved, and one page as a PDF of its own for the large picture.
import { describe, it, expect, afterAll } from 'vitest';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { closeOcr } from '../src/lib/doctext.js';
import { startBackscanWorker } from '../src/lib/backscan.js';
import { testApp } from './helpers/app.js';

afterAll(async () => { await closeOcr(); });

/** Pages made on a computer, each a few lines of text from the top; size is the paper's. */
async function stack(pages: { lines: string[]; size?: [number, number] }[]) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const p of pages) {
    const pg = doc.addPage(p.size ?? [612, 792]);
    p.lines.forEach((l, i) => pg.drawText(l, { x: 50, y: pg.getHeight() - 60 - i * 24, size: i === 0 ? 16 : 11, font }));
  }
  return Buffer.from(await doc.save());
}

describe('back-scanning with no separator sheets', () => {
  it('marks where documents seem to start, suggests a section for each group of pages, and changes nothing until saved', async () => {
    const t = await testApp();
    try {
      const p = t.addPilot('Morgan Testpilot', ['BE20 Captain']);
      t.addPilot('Casey Otherpilot', ['BE20 Captain']);
      const sec = (num: string) => (t.db.prepare('SELECT id FROM sections WHERE num = ?').get(num) as { id: number }).id;
      const item = t.addItem('Medical certificate', { section: '03', rule: 'document' });
      t.db.prepare("INSERT INTO assignments (pilot_id, item_id, status, assigned_at) VALUES (?, ?, 'active', 'x')").run(p.pid, item);
      t.addUser('admin@x.ca', 'admin');
      t.addUser('pilot@x.ca', 'pilot');
      const admin = await t.login('admin@x.ca');
      const pdf = await stack([
        { lines: ['MEDICAL CERTIFICATE', 'Morgan Testpilot', 'Date of examination 2026-03-14', 'Expiry 2027-03-31'] },
        { lines: ['Pilot proficiency check report', 'Page 1 of 2', 'Morgan Testpilot'] },
        { lines: ['Pilot proficiency check report', 'Page 2 of 2', 'Signed by the check pilot'] },
        { lines: ['DANGEROUS GOODS', 'Certificate of training', 'Morgan Testpilot', 'Completed 2025-02-10'] },
        { lines: ['A letter with nothing to go by', 'Casey Otherpilot wrote this made-up page.'] },
        { lines: ['A receipt on small paper'], size: [396, 612] },
      ]);
      const id = ((await admin.upload('/api/backscan', pdf, 'stack.pdf', { pilotId: String(p.pid) })).body as any).id;
      const w = startBackscanWorker({ db: t.db, key: t.ctx.key, files: t.ctx.batches, autostart: false });
      await w.runOnce();
      const b = (await admin.get(`/api/backscan/${id}`)).body as any;
      // No sheets: the whole stack is one document to start with.
      expect(b.parts.map((x: any) => x.pages)).toEqual([[1, 2, 3, 4, 5, 6]]);

      const starts = ((await admin.get(`/api/backscan/${id}/starts`)).body as any).starts as { n: number; why: string }[];
      // Page 1 starts the scan anyway; page 3 says "page 2 of 2", so it is never a start.
      expect(starts.map((s) => s.n)).toEqual([2, 4, 5, 6]);
      expect(starts[0].why).toContain('page 1 of 2');
      expect(starts[1].why).toContain('Dangerous Goods');
      expect(starts[2].why).toContain('Casey Otherpilot');
      expect(starts[3].why).toContain('different size');

      const groups = [[1], [2, 3], [4], [5, 6]].map((pages) => ({ pages, pilotId: p.pid, sectionId: null }));
      const sug = ((await admin.post(`/api/backscan/${id}/suggest`, { parts: groups })).body as any).parts;
      expect(sug[0]).toMatchObject({ pages: [1], item: { id: item, sure: true }, sectionId: sec('03'), expiry: { date: '2027-03-31' } });
      expect(sug[1]).toMatchObject({ item: null, sectionId: null });
      // No training item looks like it, but a section's own name is its heading.
      expect(sug[2]).toMatchObject({ item: null, sectionId: sec('07') });
      expect(sug[3].preview).toContain('letter');
      expect((await admin.post(`/api/backscan/${id}/suggest`, { parts: [{ pages: [99] }] })).status).toBe(400);
      // Asking changed nothing.
      expect(((await admin.get(`/api/backscan/${id}`)).body as any).parts.map((x: any) => x.pages)).toEqual([[1, 2, 3, 4, 5, 6]]);

      // One page as a PDF of its own.
      const one = await admin.get(`/api/backscan/${id}/pages/4/pdf`);
      expect(one.status).toBe(200);
      expect(one.raw.headers['content-type']).toBe('application/pdf');
      expect((await PDFDocument.load(one.body as Buffer)).getPageCount()).toBe(1);
      expect((await admin.get(`/api/backscan/${id}/pages/77/pdf`)).status).toBe(404);

      // Saved, the section named on the paper is carried as a suggestion to check, not as a fact.
      expect((await admin.put(`/api/backscan/${id}/parts`, { parts: groups })).status).toBe(200);
      const after = (await admin.get(`/api/backscan/${id}`)).body as any;
      expect(after.parts.map((x: any) => [x.pages, x.section_id])).toEqual([[[1], null], [[2, 3], null], [[4], null], [[5, 6], null]]);
      expect(after.parts[2].suggest).toMatchObject({ item: null, sectionId: sec('07'), sectionByName: true });

      // Administrators only.
      const pilot = await t.login('pilot@x.ca');
      expect((await pilot.get(`/api/backscan/${id}/starts`)).status).toBe(403);
      expect((await pilot.post(`/api/backscan/${id}/suggest`, { parts: groups })).status).toBe(403);
      expect((await pilot.get(`/api/backscan/${id}/pages/1/pdf`)).status).toBe(403);

      // A scan thrown away and another uploaded straight after takes the same number: its pages are its own.
      expect((await admin.del(`/api/backscan/${id}`)).status).toBe(200);
      const id2 = ((await admin.upload('/api/backscan', await stack([{ lines: ['A receipt on small paper'], size: [396, 612] }]), 'small.pdf')).body as any).id;
      expect(id2).toBe(id);
      await w.runOnce();
      const small = await PDFDocument.load((await admin.get(`/api/backscan/${id2}/pages/1/pdf`)).body as Buffer);
      expect(small.getPage(0).getWidth()).toBe(396);
      await w.stop();
    } finally { await t.close(); }
  }, 120_000);
});
