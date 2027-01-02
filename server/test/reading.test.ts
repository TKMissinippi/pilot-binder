// Required reading (lib/reading.ts, routes/reading.ts): publish, read every page, sign, the trail, revisions,
// overdue counting as not current, and what the database refuses.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { testApp } from './helpers/app.js';
import { addDays, clearUnusedFiles, loadFile, readingNotices, sync } from '../src/lib/reading.js';
import { parseMemo } from '../src/lib/memo.js';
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
/** Opens a page and stays on it this long. The server counts no more time than has passed, so its clock is moved on. */
let ahead = 0;
const realNow = Date.now.bind(Date);
async function read(c: Awaited<ReturnType<T['login']>>, rev: number, page: number, seconds: number) {
  expect((await c.get(`/api/reading/rev/${rev}/page/${page}`)).status).toBe(200);
  ahead += seconds * 1000;
  return c.post(`/api/reading/rev/${rev}/view`, { page, seconds });
}
const BASE = { kind: 'sign', dueDays: 14, remindBefore: [7, 2], remindEvery: 3, tellChief: true, notCurrent: true };

beforeAll(async () => {
  vi.spyOn(Date, 'now').mockImplementation(() => realNow() + ahead);
  t = await testApp();
  t.addUser('admin@x.ca', 'admin');
  samIds = t.addPilot('Sam Okafor', ['BE20']);
  t.addPilot('Morgan Lavallee', ['C208B']);
  admin = await t.login('admin@x.ca');
  sam = await t.login('samokafor@x.ca');
  morgan = await t.login('morganlavallee@x.ca');
});
afterAll(async () => { vi.restoreAllMocks(); await t.close(); });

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
    await read(sam, revId, 1, 20);
    await read(sam, revId, 2, 0); // flicked past: not seen
    const early = await sam.post(`/api/reading/rev/${revId}/sign`, { signature: SIG });
    expect(early.status).toBe(409);
    expect(early.body.error).toContain('2 pages still to go');
    await read(sam, revId, 2, 15);
    const v = await read(sam, revId, 3, 12);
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
    // The office's list of who is late, and a reminder to one person only.
    const late = (await admin.get('/api/reading')).body.late;
    expect(late).toHaveLength(1);
    expect(late[0]).toMatchObject({ userId: samIds.uid, docId, title: 'Ops Bulletin 2026-14', daysLate: 1, pages: 2, pagesSeen: 0, notCurrent: true });
    expect((await admin.post(`/api/reading/${docId}/remind`, { userId: samIds.uid + 1000 })).body.reminded).toBe(0);
    expect((await admin.post(`/api/reading/${docId}/remind`, { userId: samIds.uid })).body.reminded).toBe(1);
    expect((await admin.get('/api/reading')).body.late[0].remindedAt).toBeTruthy();
    expect((await sam.post(`/api/reading/${docId}/remind`, {})).status).toBe(403);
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

describe('document library', () => {
  it('a memo typed in PTR becomes a letterhead PDF, read and signed like any document', async () => {
    const body = 'Over the holidays we fly a reduced schedule.\n\n# What changes\n- Minimum rest is **12 hours**.\n- Swaps go to dispatch.';
    const m = await admin.post('/api/reading/memo', { title: 'Crew rest over the holidays', rev: 'Rev 1', to: 'All pilots', from: '', body });
    expect(m.status, JSON.stringify(m.body)).toBe(200);
    expect(m.body.pages).toBe(1);
    const pdfDoc = await PDFDocument.load(loadFile(t.db, t.ctx.key, m.body.file));
    expect(pdfDoc.getTitle()).toBe('Crew rest over the holidays');
    const r = await admin.post('/api/reading', { ...BASE, title: 'Crew rest over the holidays', category: 'Memo', audience: { kind: 'everyone', tags: [], roles: [] },
      revision: { file: m.body.file, rev: 'Rev 1', note: null, memo: { to: 'All pilots', from: 'Ops', body } }, publish: true });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.asked).toBeGreaterThan(1);
    const d = (await admin.get(`/api/reading/${r.body.id}`)).body;
    expect(d.category).toBe('Memo');
    expect(d.current.memo).toEqual({ to: 'All pilots', from: 'Ops', body });
    const mine = (await morgan.get('/api/my/reading')).body.toSign.find((x: any) => x.title === 'Crew rest over the holidays');
    expect(mine).toMatchObject({ pages: 1 });
    expect((await admin.post('/api/reading/memo', { title: 'Empty', rev: 'Rev 1', body: '  ' })).status).toBe(400);
  });

  it('reads the memo markup: headings, bullets, bold, paragraphs', () => {
    const b = parseMemo('One\ntwo\n\n# Head\n- a **b** c\n* d\n**open');
    expect(b.map((x) => x.kind)).toEqual(['p', 'h', 'li', 'li', 'p']);
    expect(b[0].words.map((w) => w.t)).toEqual(['One', 'two']);
    expect(b[2].words).toEqual([{ t: 'a', b: false }, { t: 'b', b: true }, { t: 'c', b: false }]);
    expect(b[4].words).toEqual([{ t: '**open', b: false }]);
  });

  it('keeps one copy of a PDF, and says where it already is', async () => {
    const data = await pdf(2, 'Policy');
    const first = await admin.upload('/api/reading/upload', data, 'policy.pdf');
    expect(first.body.existing).toBeNull();
    const r = await admin.post('/api/reading', { ...BASE, kind: 'reference', title: 'Fatigue policy', category: 'Policy', audience: { kind: 'everyone', tags: [], roles: [] }, revision: { file: first.body.file, rev: 'Rev 1', note: null }, publish: true });
    const again = await admin.upload('/api/reading/upload', data, 'policy copy.pdf');
    expect(again.body.file).toBe(first.body.file);
    expect(again.body.existing).toEqual({ id: r.body.id, title: 'Fatigue policy', rev: 'Rev 1' });
    expect((t.db.prepare('SELECT COUNT(*) n FROM reading_files WHERE sha256 = ?').get(first.body.file) as { n: number }).n).toBe(1);
    // The pilot sees it in the Library, with its type.
    expect((await morgan.get('/api/my/reading')).body.library.find((l: any) => l.title === 'Fatigue policy')).toMatchObject({ category: 'Policy' });
  });

  it('a library document can be made required reading later', async () => {
    const f = await upload(1, 'sops.pdf');
    const r = await admin.post('/api/reading', { ...BASE, kind: 'reference', title: 'Winter SOPs', category: 'SOP', audience: { kind: 'everyone', tags: [], roles: [] }, revision: { file: f.file, rev: 'Rev 1', note: null }, publish: true });
    expect(r.body.asked).toBe(0);
    const ch = await admin.patch(`/api/reading/${r.body.id}`, { ...BASE, kind: 'sign', title: 'Winter SOPs', category: 'SOP', audience: { kind: 'everyone', tags: [], roles: [] } });
    expect(ch.status, JSON.stringify(ch.body)).toBe(200);
    expect((await morgan.get('/api/my/reading')).body.toSign.map((x: any) => x.title)).toContain('Winter SOPs');
    expect((await admin.get(`/api/reading/${r.body.id}`)).body.category).toBe('SOP');
  });

  it('clears uploads that were never put in a document, and keeps the rest', async () => {
    const lone = (await admin.upload('/api/reading/upload', await pdf(1, 'Forgotten'), 'forgotten.pdf')).body as { file: string };
    const later = new Date(Date.now() + 2 * 86_400_000).toISOString();
    const kept = (t.db.prepare('SELECT COUNT(*) n FROM reading_files WHERE sha256 IN (SELECT file_sha256 FROM reading_revisions)').get() as { n: number }).n;
    expect(clearUnusedFiles(t.db, later)).toBeGreaterThanOrEqual(1);
    expect(t.db.prepare('SELECT 1 FROM reading_files WHERE sha256 = ?').get(lone.file)).toBeUndefined();
    expect((t.db.prepare('SELECT COUNT(*) n FROM reading_files').get() as { n: number }).n).toBe(kept);
  });

  it('opens a document again at the page the reader was last on', async () => {
    const f = await upload(5, 'long-manual.pdf');
    const r = await admin.post('/api/reading', { ...BASE, kind: 'reference', title: 'Long manual', audience: { kind: 'everyone', tags: [], roles: [] }, revision: { file: f.file, rev: 'Rev 1', note: null }, publish: true });
    const rev = (await morgan.get('/api/my/reading')).body.library.find((l: any) => l.docId === r.body.id).revisionId;
    expect((await morgan.get(`/api/reading/rev/${rev}`)).body.lastPage).toBeNull();
    await read(morgan, rev, 1, 3);
    await read(morgan, rev, 4, 3);
    expect((await morgan.get(`/api/reading/rev/${rev}`)).body.lastPage).toBe(4);
    expect((await sam.get(`/api/reading/rev/${rev}`)).body.lastPage).toBeNull(); // each reader has their own place
  });

  it('a draft that someone has opened can still be changed, and the old one never comes back', async () => {
    const f1 = await upload(1, 'draft-a.pdf');
    const audience = { kind: 'everyone', tags: [], roles: [] };
    const r = await admin.post('/api/reading', { ...BASE, title: 'Drafted', audience, revision: { file: f1.file, rev: 'Rev 1', note: null } });
    const first = (await admin.get(`/api/reading/${r.body.id}`)).body.draft;
    expect(first.file).toBe(f1.file);
    await read(admin, first.id, 1, 4);
    const f2 = await upload(2, 'draft-b.pdf');
    const again = await admin.post(`/api/reading/${r.body.id}/revision`, { file: f2.file, rev: 'Rev 1', note: null });
    expect(again.status, JSON.stringify(again.body)).toBe(200);
    expect((await admin.get(`/api/reading/${r.body.id}`)).body.draft).toMatchObject({ rev: 'Rev 1', pages: 2 });
    expect((await admin.post(`/api/reading/${r.body.id}/publish`, {})).status).toBe(200);
    const d = (await admin.get(`/api/reading/${r.body.id}`)).body;
    expect(d.draft).toBeNull();
    expect(d.revisions).toHaveLength(1);
    expect(d.current.pages).toBe(2);
  });

  it('signing in the evening of the due date is on time, though it is already tomorrow in UTC', async () => {
    const f = await upload(1, 'evening.pdf');
    const r = await admin.post('/api/reading', { ...BASE, title: 'Evening memo', audience: { kind: 'everyone', tags: [], roles: [] }, revision: { file: f.file, rev: 'Rev 1', note: null }, publish: true });
    const morganId = (t.db.prepare("SELECT id FROM users WHERE email = 'morganlavallee@x.ca'").get() as { id: number }).id;
    // 9 PM on 10 March in Winnipeg.
    t.db.prepare("UPDATE reading_assignments SET due_on = '2026-03-10', signed_at = '2026-03-11T02:00:00.000Z', statement = 'x' WHERE doc_id = ? AND user_id = ?").run(r.body.id, morganId);
    const line = (await admin.get(`/api/reading/${r.body.id}`)).body.people.find((p: any) => p.userId === morganId);
    expect(line).toMatchObject({ state: 'signed', daysLate: 0 });
  });

  it('put back in use, the people asked again are told their new due date', async () => {
    const f = await upload(1, 'back.pdf');
    const r = await admin.post('/api/reading', { ...BASE, title: 'Back in use', audience: { kind: 'everyone', tags: [], roles: [] }, revision: { file: f.file, rev: 'Rev 1', note: null }, publish: true });
    const told = () => (t.db.prepare("SELECT COUNT(*) n FROM notifications WHERE channel = 'app' AND subject = 'To read and sign: Back in use'").get() as { n: number }).n;
    const n = told();
    expect(n).toBeGreaterThan(0);
    await admin.post(`/api/reading/${r.body.id}/archive`, { archived: true });
    t.db.prepare('UPDATE reading_docs SET due_days = 21 WHERE id = ?').run(r.body.id);
    await admin.post(`/api/reading/${r.body.id}/archive`, { archived: false });
    expect(told()).toBe(2 * n);
  });

  it('counts only the people a manual is for as having opened it, and people, not papers, as late', async () => {
    const f = await upload(1, 'for-nobody-here.pdf');
    const r = await admin.post('/api/reading', { ...BASE, kind: 'reference', title: 'C208B notes', audience: { kind: 'tags', tags: [t.tagId('C208B')], roles: [] }, revision: { file: f.file, rev: 'Rev 1', note: null }, publish: true });
    const rev = (await admin.get(`/api/reading/${r.body.id}`)).body.current.id;
    await read(admin, rev, 1, 3);
    const row = async () => (await admin.get('/api/reading')).body.docs.find((d: any) => d.id === r.body.id);
    expect(await row()).toMatchObject({ opened: 0, audienceCount: 1 });
    await read(morgan, rev, 1, 3);
    expect(await row()).toMatchObject({ opened: 1, audienceCount: 1 });
    expect((await admin.get(`/api/reading/${r.body.id}/export`)).status).toBe(200);
    // Morgan is late on every document asked of them: one person.
    t.db.prepare("UPDATE reading_assignments SET due_on = '2026-01-05' WHERE signed_at IS NULL AND user_id = (SELECT id FROM users WHERE email = 'morganlavallee@x.ca')").run();
    const list = (await admin.get('/api/reading')).body;
    expect(list.late.length).toBeGreaterThan(1);
    expect(list.totals.overdue).toBe(new Set(list.late.map((l: any) => l.userId)).size);
  });
});

describe('who can open and sign what (security plan, part 8)', () => {
  const everyone = { kind: 'everyone', tags: [], roles: [] };
  const publish = async (title: string, pages: number, more: object = {}) => {
    const f = await upload(pages, `${title}.pdf`);
    const r = await admin.post('/api/reading', { ...BASE, title, audience: everyone, revision: { file: f.file, rev: 'Rev 1', note: null }, publish: true, ...more });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return { id: r.body.id as number, rev: (await admin.get(`/api/reading/${r.body.id}`)).body.current.id as number };
  };

  it('counts a page only if it was sent to that person, and never more time than has passed', async () => {
    const { rev } = await publish('Claimed, not read', 3);
    const say = (c: typeof sam, page: number, seconds: number) => c.post(`/api/reading/rev/${rev}/view`, { page, seconds });
    // Never sent: refused, and nothing is logged. Somebody else having opened it does not help.
    await read(morgan, rev, 1, 5);
    const claimed = await say(sam, 1, 60);
    expect(claimed.status).toBe(409);
    expect((await sam.get(`/api/reading/rev/${rev}`)).body).toMatchObject({ seen: [], seconds: 0 });
    // All pages fetched at once, then an hour claimed on each: only the time that really passed, once.
    for (const n of [1, 2, 3]) await sam.get(`/api/reading/rev/${rev}/page/${n}`);
    ahead += 10_000;
    for (const n of [1, 2, 3]) expect((await say(sam, n, 3600)).status).toBe(200);
    const p = (await sam.get(`/api/reading/rev/${rev}`)).body;
    expect(p.seen).toEqual([1]);
    expect(p.seconds).toBeGreaterThanOrEqual(10);
    expect(p.seconds).toBeLessThan(15);
    const early = await sam.post(`/api/reading/rev/${rev}/sign`, { signature: SIG });
    expect(early.status).toBe(409);
    expect(early.body.error).toContain('2 pages still to go (2, 3)');
    for (const n of [2, 3]) await read(sam, rev, n, 6);
    expect((await sam.post(`/api/reading/rev/${rev}/sign`, { signature: SIG })).status).toBe(200);
  });

  it('someone taken off the job can no longer open or sign it, at once', async () => {
    const jo = t.addPilot('Jo Cardinal', ['C208B']);
    const c = await t.login(jo.email);
    const { rev } = await publish('C208B only', 1, { audience: { kind: 'tags', tags: [t.tagId('C208B')], roles: [] } });
    await read(c, rev, 1, 5);
    t.db.prepare('DELETE FROM pilot_tags WHERE pilot_id = ?').run(jo.pid);
    // Nothing has brought the assignments in step yet: it is still open in the database.
    expect(t.db.prepare('SELECT 1 FROM reading_assignments WHERE user_id = ? AND revision_id = ? AND withdrawn_at IS NULL').get(jo.uid, rev)).toBeTruthy();
    expect((await c.get(`/api/reading/rev/${rev}`)).status).toBe(404);
    expect((await c.get(`/api/reading/rev/${rev}/page/1`)).status).toBe(404);
    expect((await c.post(`/api/reading/rev/${rev}/view`, { page: 1, seconds: 1 })).status).toBe(404);
    expect((await c.post(`/api/reading/rev/${rev}/sign`, { signature: SIG })).status).toBe(409);
  });

  it('a draft, an old revision and an archived document stay closed to the people they were not given to', async () => {
    const f = await upload(1, 'closed.pdf');
    const draft = await admin.post('/api/reading', { ...BASE, title: 'Still a draft', audience: everyone, revision: { file: f.file, rev: 'Rev 1', note: null } });
    const draftRev = (await admin.get(`/api/reading/${draft.body.id}`)).body.draft.id;
    const doc = await publish('Revised', 1);
    const f2 = await upload(1, 'closed2.pdf');
    await admin.post(`/api/reading/${doc.id}/revision`, { file: f2.file, rev: 'Rev 2', note: null, resign: true, publish: true });
    const gone = await publish('Put away', 1);
    await admin.post(`/api/reading/${gone.id}/archive`, { archived: true });
    for (const rev of [draftRev, doc.rev, gone.rev]) for (const u of [`/api/reading/rev/${rev}`, `/api/reading/rev/${rev}/page/1`]) expect((await morgan.get(u)).status, u).toBe(404);
  });
});
