// The Admin tools' own rules: names, end dates, the audit log's filters and wording, and settings in plain words.
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import ExcelJS from 'exceljs';
import { testApp } from './helpers/app.js';
import { seedDemo } from '../src/lib/demo.js';
import { today } from '../src/rules/dates.js';
import { auditSentence } from '../src/lib/auditText.js';
import { parseWorkbook, previewImport } from '../src/lib/importMaster.js';

const day = (n: number) => today(new Date(Date.now() + n * 86400_000));
async function world() {
  const t = await testApp();
  await seedDemo(t.db, t.ctx.key);
  t.addUser('boss@x.ca', 'admin');
  return { t, a: await t.login('boss@x.ca') };
}

describe('admin tools', () => {
  it('a name already used, or only spaces, is refused in words', async () => {
    const { t, a } = await world();
    const tag = await a.post('/api/tags', { name: '  Float rating ', category: 'Qualification' });
    expect(t.db.prepare('SELECT name FROM tags WHERE id = ?').get(tag.body.id)).toEqual({ name: 'Float rating' });
    for (const q of ['', '?preview=1']) expect(await a.patch(`/api/tags/${tag.body.id}${q}`, { name: 'medevac' })).toMatchObject({ status: 409, body: { error: 'That tag already exists.' } });
    expect((await a.patch(`/api/tags/${tag.body.id}`, { name: 'Float Rating' })).status).toBe(200); // its own name, other capitals
    expect((await a.patch(`/api/tags/${tag.body.id}`, { name: '   ' })).status).toBe(400);
    expect((await a.post('/api/tags', { name: '   ' })).status).toBe(400);

    const items = (await a.get('/api/training')).body as any[];
    const [one, two] = items;
    const body = { name: two.name, sectionId: one.section_id, rule: one.rule, months: one.months, anyTags: one.anyTags, allTags: one.allTags };
    expect(await a.put(`/api/training/${one.id}`, body)).toMatchObject({ status: 409, body: { error: 'An item with that name exists.' } });
    expect((await a.put(`/api/training/${one.id}`, { ...body, name: ' ' })).status).toBe(400);
    expect((await a.put(`/api/training/${one.id}`, { ...body, name: one.name, sectionId: 99999 })).status).toBe(400);
    expect((await a.put(`/api/training/${one.id}`, { ...body, name: one.name })).status).toBe(200);
    await t.close();
  });

  it("an auditor can't be invited with an end date gone by; a past date still ends access they have", async () => {
    const { t, a } = await world();
    const who = { name: 'TC Auditor', email: 'tc@x.ca', roles: ['auditor'] };
    expect(await a.post('/api/users', { ...who, accessExpiresAt: day(-1) })).toMatchObject({ status: 400, body: { error: 'That end date has already passed.' } });
    expect((await a.post('/api/users', { ...who, name: '  ', accessExpiresAt: today() })).status).toBe(400);
    const u = await a.post('/api/users', { ...who, accessExpiresAt: today() });
    expect(u.status).toBe(200);
    expect((await a.patch(`/api/users/${u.body.id}`, { accessExpiresAt: day(-1) })).status).toBe(200);
    expect((await a.patch(`/api/users/${u.body.id}`, { accessExpiresAt: day(30) })).status).toBe(200);
    await t.close();
  });

  it('the audit log filters by several kinds at once', async () => {
    const { t, a } = await world();
    await a.patch('/api/settings', { idleMinutes: 45 });
    await a.post('/api/departments', { name: 'Hangar' });
    await a.post('/api/tags', { name: 'Skis' });
    const got = (await a.get('/api/audit?action=tag.,department.')).body as any[];
    expect(new Set(got.map((x) => x.action))).toEqual(new Set(['tag.created', 'department.created']));
    expect(got.find((x) => x.action === 'department.created').text).toMatch(/added the department Hangar\.$/);
    await t.close();
  });

  it('every action the server records has its wording', async () => {
    const { t } = await world();
    const files = (d: string): string[] => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(path.join(d, e.name)) : e.name.endsWith('.ts') ? [path.join(d, e.name)] : []));
    const used = new Set<string>();
    for (const f of files(path.join(import.meta.dirname, '../src'))) {
      const s = fs.readFileSync(f, 'utf8');
      for (const m of s.matchAll(/\.log\(req, ([^;\n]*?), '|\baction: ([^,\n]*)/g)) for (const n of (m[1] ?? m[2]).matchAll(/'([a-z_]+\.[a-z_]+)'/g)) used.add(n[1]);
    }
    expect(used.size).toBeGreaterThan(150);
    // Add the words to VERB in src/lib/auditText.ts.
    const bare = [...used].filter((action) => action !== 'access.levels_changed' && auditSentence(t.db, { id: 1, at: '', actor_label: 'X', action, entity: null, entity_id: null, detail: null }) === `X ${action.replace(/[._]/g, ' ')}.`);
    expect(bare).toEqual([]);
    await t.close();
  });

  it('the import preview says which medicals wait for a date of birth', async () => {
    const { t } = await world();
    const wb = new ExcelJS.Workbook();
    wb.addWorksheet('Pilots').addRows([['Pilot', 'Email'], ['New Person', 'new@x.ca']]);
    wb.addWorksheet('Records').addRows([['Pilot', 'Item', 'Completed on', 'Document expiry'], ['New Person', 'Medical certificate', '2026-05-14', '']]);
    const p = previewImport(t.db, await parseWorkbook(Buffer.from(await wb.xlsx.writeBuffer())), () => true);
    expect(p.records).toEqual({ add: 0, problems: [expect.stringContaining('New Person has no date of birth yet')] });
    await t.close();
  });
});
