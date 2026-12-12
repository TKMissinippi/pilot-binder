// Required reading (lib/reading.ts, routes/reading.ts): publish, read every page, sign, the trail, revisions,
// overdue counting as not current, and what the database refuses.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { testApp } from './helpers/app.js';
import { addDays, readingNotices, sync } from '../src/lib/reading.js';
import { today } from '../src/rules/dates.js';

type T = Awaited<ReturnType<typeof testApp>>;
let t: T;
let admin: Awaited<ReturnType<T['login']>>;
let sam: Awaited<ReturnType<T['login']>>;
let morgan: Awaited<ReturnType<T['login']>>;
let samIds: { uid: number; pid: number };
const SIG = `data:image/png;base64,${Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex').toString('base64')}`;

async function pdf(pages: number, word = 'Page') {
  const doc = await PDFDocument.create();
  const f = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 1; i <= pages; i++) doc.addPage([300, 400]).drawText(`${word} ${i}`, { x: 40, y: 300, size: 24, font: f });
  return Buffer.from(await doc.save());
}
async function upload(pages: number, name = 'bulletin.pdf') {
  const r = await admin.upload('/api/reading/upload', await pdf(pages), name);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body as { file: string; pages: number };
}
const BASE = { kind: 'sign', dueDays: 14, remindBefore: [7, 2], remindEvery: 3, tellChief: true, notCurrent: true };

beforeAll(async () => {
  t = await testApp();
  t.addUser('admin@x.ca', 'admin');
  samIds = t.addPilot('Sam Okafor', ['BE20']);
  t.addPilot('Morgan Lavallee', ['C208B']);
  admin = await t.login('admin@x.ca');
  sam = await t.login('samokafor@x.ca');
  morgan = await t.login('morganlavallee@x.ca');
});
afterAll(async () => { await t.close(); });

describe('required reading', () => {
  let docId: number;
  let revId: number;

  it('publishes a document to the people with a tag', async () => {
    const f = await upload(3);
    expect(f.pages).toBe(3);
    const aud = await admin.post('/api/reading/audience', { kind: 'tags', tags: [t.tagId('BE20')], roles: [] });
    expect(aud.body.names).toEqual(['samokafor']);
    const r = await admin.post('/api/reading', { ...BASE, title: 'Ops Bulletin 2026-14', audience: { kind: 'tags', tags: [t.tagId('BE20')], roles: [] }, revision: { file: f.file, rev: 'Rev 1', note: null }, publish: true });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.asked).toBe(1);
    docId = r.body.id;
    const mine = await sam.get('/api/my/reading');
    expect(mine.body.toSign).toHaveLength(1);
    expect(mine.body.toSign[0]).toMatchObject({ title: 'Ops Bulletin 2026-14', pages: 3, dueOn: addDays(today(), 14), seen: 0 });
    revId = mine.body.toSign[0].revisionId;
    expect((await morgan.get('/api/my/reading')).body.toSign).toHaveLength(0);
    // Told in the app.
    expect(t.db.prepare("SELECT subject FROM notifications WHERE user_id = ? AND channel = 'app'").all(samIds.uid)).toEqual([{ subject: 'To read and sign: Ops Bulletin 2026-14' }]);
  });

  it('shows pages only to the people asked, as pictures that are not kept', async () => {
    const page = await sam.get(`/api/reading/rev/${revId}/page/1`);
    expect(page.status).toBe(200);
    expect(page.raw.headers['content-type']).toBe('image/png');
    expect(page.raw.headers['cache-control']).toContain('no-store');
    expect((await sam.get(`/api/reading/rev/${revId}/page/4`)).status).toBe(404);
    expect((await morgan.get(`/api/reading/rev/${revId}/page/1`)).status).toBe(404);
    expect((await morgan.get(`/api/reading/rev/${revId}`)).status).toBe(404);
  }, 30_000);

  it('refuses a signature until every page has been seen', async () => {
    await sam.post(`/api/reading/rev/${revId}/view`, { page: 1, seconds: 20 });
    await sam.post(`/api/reading/rev/${revId}/view`, { page: 2, seconds: 0 }); // flicked past: not seen
    const early = await sam.post(`/api/reading/rev/${revId}/sign`, { signature: SIG });
    expect(early.status).toBe(409);
    expect(early.body.error).toContain('2 pages still to go');
    await sam.post(`/api/reading/rev/${revId}/view`, { page: 2, seconds: 15 });
    const v = await sam.post(`/api/reading/rev/${revId}/view`, { page: 3, seconds: 12 });
    expect(v.body.seen).toEqual([1, 2, 3]);
    const ok = await sam.post(`/api/reading/rev/${revId}/sign`, { signature: SIG });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.statement).toBe('I, samokafor, have read and understood Ops Bulletin 2026-14 (Rev 1) and will follow it.');
    expect((await sam.post(`/api/reading/rev/${revId}/sign`, { signature: SIG })).status).toBe(409);
    // Still readable, nothing left to sign.
    const mine = await sam.get('/api/my/reading');
    expect(mine.body.toSign).toHaveLength(0);
    expect(mine.body.signed[0]).toMatchObject({ title: 'Ops Bulletin 2026-14', rev: 'Rev 1', canOpen: true });
    expect((await sam.get(`/api/reading/rev/${revId}`)).body.mode).toBe('read');
  });

  it('shows the office the trail, person by person', async () => {
    const d = await admin.get(`/api/reading/${docId}`);
    expect(d.body.people).toHaveLength(1);
    expect(d.body.people[0]).toMatchObject({ name: 'samokafor', state: 'signed', pagesSeen: 3, pages: 3, seconds: 47, rev: 'Rev 1', quick: false });
    const tl = await admin.get(`/api/reading/${docId}/people/${samIds.uid}`);
    expect(tl.body.events.map((e: any) => e.kind)).toEqual(['assigned', 'page', 'page', 'page', 'page', 'signed']);
    expect(tl.body.signature.png).toMatch(/^data:image\/png;base64,/);
    const list = await admin.get('/api/reading');
    expect(list.body.docs[0]).toMatchObject({ title: 'Ops Bulletin 2026-14', signed: 1, total: 1, overdue: 0 });
    const pdfOut = await admin.get(`/api/reading/${docId}/export`);
    expect(pdfOut.status).toBe(200);
    expect(pdfOut.raw.headers['content-type']).toBe('application/pdf');
    // The audit log has it.
    const actions = (t.db.prepare("SELECT action FROM audit_log WHERE action LIKE 'reading.%'").all() as { action: string }[]).map((a) => a.action);
    expect(actions).toEqual(expect.arrayContaining(['reading.file_uploaded', 'reading.created', 'reading.published', 'reading.signed', 'reading.exported']));
  });

  it('never lets a signature or the reading log be changed', () => {
    expect(() => t.db.prepare('UPDATE reading_assignments SET signed_at = ? WHERE doc_id = ?').run('2020-01-01T00:00:00Z', docId)).toThrow(/never changed/);
    expect(() => t.db.prepare('DELETE FROM reading_assignments WHERE doc_id = ?').run(docId)).toThrow(/never deleted/);
    expect(() => t.db.prepare('DELETE FROM reading_views').run()).toThrow(/never deleted/);
  });

  it('a new revision with "sign again" asks everyone again; without it, signatures stay good', async () => {
    const f = await upload(2, 'rev2.pdf');
    const keep = await admin.post(`/api/reading/${docId}/revision`, { file: f.file, rev: 'Rev 2', note: 'Typo fixed', resign: false, publish: true });
    expect(keep.status, JSON.stringify(keep.body)).toBe(200);
    expect((await sam.get('/api/my/reading')).body.toSign).toHaveLength(0);
    const f3 = await upload(2, 'rev3.pdf');
    await admin.post(`/api/reading/${docId}/revision`, { file: f3.file, rev: 'Rev 3', note: 'Section 4 rewritten', resign: true, publish: true });
    const mine = await sam.get('/api/my/reading');
    expect(mine.body.toSign).toHaveLength(1);
    expect(mine.body.toSign[0]).toMatchObject({ rev: 'Rev 3', note: 'Section 4 rewritten', seen: 0 });
  });

  it('overdue on a document that counts makes the pilot not current, and tells them and the chief pilot', async () => {
    t.db.prepare('UPDATE reading_assignments SET due_on = ? WHERE doc_id = ? AND signed_at IS NULL').run(addDays(today(), -1), docId);
    const binder = await sam.get('/api/my/binder');
    expect(binder.body.overall).toBe('expired');
    expect(binder.body.readingOverdue).toEqual(['Ops Bulletin 2026-14']);
    const list = await admin.get('/api/pilots');
    expect(list.body.find((p: any) => p.name === 'Sam Okafor').overall).toBe('expired');
    const cur = await admin.get('/api/currency');
    const row = (cur.body.pilots ?? cur.body).find((p: any) => p.name === 'Sam Okafor');
    expect(row.blockers).toContainEqual({ item: 'Required reading: Ops Bulletin 2026-14', status: 'overdue' });
    readingNotices(t.db, { remind: true });
    const subjects = (t.db.prepare("SELECT subject FROM notifications WHERE channel = 'app' AND subject LIKE 'Overdue:%'").all() as { subject: string }[]).map((s) => s.subject);
    expect(subjects).toEqual(expect.arrayContaining(['Overdue: Ops Bulletin 2026-14', 'Overdue: samokafor, Ops Bulletin 2026-14']));
    // Switched to "only remind": current again.
    const d = (await admin.get(`/api/reading/${docId}`)).body;
    await admin.patch(`/api/reading/${docId}`, { title: d.title, kind: d.kind, audience: d.audience, dueDays: d.dueDays, remindBefore: d.remindBefore, remindEvery: d.remindEvery, tellChief: d.tellChief, notCurrent: false });
    expect((await sam.get('/api/my/binder')).body.overall).not.toBe('expired');
  });

  it('a pilot who leaves the audience is no longer asked, and a new one is', async () => {
    t.db.prepare('DELETE FROM pilot_tags WHERE pilot_id = ?').run(samIds.pid);
    const newcomer = t.addPilot('Alex Cree', ['BE20']);
    const r = sync(t.db);
    expect(r.find((x) => x.docId === docId)?.userIds).toEqual([newcomer.uid]);
    expect((await sam.get('/api/my/reading')).body.toSign).toHaveLength(0);
    expect((await sam.get('/api/my/reading')).body.signed).toHaveLength(1); // the signature stays on file
  });

  it('reference manuals sit in the Library with nothing to sign', async () => {
    const f = await upload(2, 'manual.pdf');
    const r = await admin.post('/api/reading', { ...BASE, kind: 'reference', title: 'PC-12 Training Manual', audience: { kind: 'everyone', tags: [], roles: [] }, revision: { file: f.file, rev: 'Rev 4', note: null }, publish: true });
    expect(r.body.asked).toBe(0);
    const mine = await morgan.get('/api/my/reading');
    expect(mine.body.library.map((l: any) => l.title)).toEqual(['PC-12 Training Manual']);
    const rev = mine.body.library[0].revisionId;
    expect((await morgan.get(`/api/reading/rev/${rev}`)).body.mode).toBe('read');
    expect((await morgan.post(`/api/reading/rev/${rev}/sign`, { signature: SIG })).status).toBe(409);
  });

  it('only the office manages it', async () => {
    expect((await sam.get('/api/reading')).status).toBe(403);
    expect((await sam.post('/api/reading/upload', {})).status).toBe(403);
  });
});
