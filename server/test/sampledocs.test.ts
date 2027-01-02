import { describe, it, expect, afterEach } from 'vitest';
import { testApp } from './helpers/app.js';
import { demoCode } from './helpers/beta.js';
import { prepareBeta } from '../src/demo/beta.js';
import { samplePdf } from '../src/demo/sampleDocs.js';
import { readText, saveText } from '../src/lib/doctext.js';
import { suggest } from '../src/lib/suggest.js';
import { DEMO_PASSWORD } from '../src/lib/demo.js';

let t: Awaited<ReturnType<typeof testApp>> | null = null;
afterEach(async () => { await t?.close(); t = null; });

describe('demo sample documents', () => {
  it('look like scans, say SAMPLE, and the dates on them can be read', async () => {
    for (const f of [
      { item: 'Medical certificate', rule: 'medical', issued: '2026-11-29', expires: '2027-12-01' },
      { item: 'Passport', rule: 'document', issued: '2026-11-15', expires: '2036-11-14' },
      { item: 'CPR / First Aid', rule: 'recurrent', issued: '2025-06-03', expires: '2028-06-30' },
    ]) {
      const pdf = await samplePdf({ ...f, pilot: 'Sam Okafor', seed: 7 });
      expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
      const text = await readText(pdf, 'application/pdf');
      const words = text.pages.flatMap((p) => p.words.map((w) => w.t));
      expect(words).toContain('SAMPLE');
      expect(words.join(' ')).toMatch(/fictitious/i);
      const s = suggest(text, [{ id: 1, name: f.item }], '2026-12-05');
      expect(s.expiry?.date, f.item).toBe(f.expires);
      expect(s.issued?.date, f.item).toBe(f.issued);
    }
  });

  it('the beta queue has a medical and a passport sent from the phone, and the passport typo is caught', async () => {
    t = await testApp({ beta: { accessCode: 'beta-test-code' } });
    await prepareBeta(t.ctx);
    const db = t.db;
    const pending = db.prepare(`SELECT r.id, r.document_id, r.expires_on, r.completed_on, i.rule, i.name, p.name AS pilot, u.role FROM records r
      JOIN training_items i ON i.id = r.item_id JOIN pilots p ON p.id = r.pilot_id JOIN users u ON u.id = r.entered_by WHERE r.status = 'pending'`).all() as any[];
    expect(pending.every((r) => r.document_id)).toBe(true);
    const med = pending.find((r) => r.rule === 'medical');
    const pass = pending.find((r) => /passport/i.test(r.name));
    expect(med).toMatchObject({ pilot: 'Sam Okafor', role: 'pilot' });
    expect(pass).toMatchObject({ pilot: 'Morgan Lavallee', role: 'pilot' });
    // Read the passport the way the background reader does, then ask the approval queue.
    const doc = await t.ctx.docs.read(pass.document_id);
    saveText(db, t.ctx.key, pass.document_id, await readText(doc!.data, doc!.mime));
    const { app } = t;
    let r = await app.inject({ method: 'POST', url: '/beta/access', headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: 'code=beta-test-code&next=%2F' });
    const gc = r.cookies.find((x) => x.name.endsWith('pb_beta'))!;
    r = await app.inject({ method: 'POST', url: '/api/auth/signin', headers: { cookie: `${gc.name}=${gc.value}`, 'x-pb-request': '1' }, payload: { email: 'chief@demo.local', password: DEMO_PASSWORD } });
    const half = r.cookies.find((x) => x.name.endsWith('pb_session'))!, gate = `${gc.name}=${gc.value}`;
    r = await app.inject({ method: 'POST', url: '/api/auth/code', headers: { cookie: `${gate}; ${half.name}=${half.value}`, 'x-pb-request': '1' }, payload: { code: await demoCode(app, gate, 'chief@demo.local') } });
    const sc = r.cookies.find((x) => x.name.endsWith('pb_session'))!;
    const q = (await app.inject({ method: 'GET', url: '/api/approvals', headers: { cookie: `${gc.name}=${gc.value}; ${sc.name}=${sc.value}` } })).json() as any[];
    const row = q.find((r) => r.id === pass.id);
    expect(row.read.expiry.differs).toBe(true);
    expect(row.read.expiry.date).not.toBe(pass.expires_on);
  });
});
