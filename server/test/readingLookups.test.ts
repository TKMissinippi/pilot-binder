// Required reading looks things up for everyone together (lib/reading.ts). Each answer must be exactly what looking at
// one person at a time gives, for every kind of access and every document, or someone could open what is not theirs.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testApp } from './helpers/app.js';
import { accessTo, currentRevision, currentRevisions, inAudience, people, progressOf, progressWhere, sync, type Audience } from '../src/lib/reading.js';
import { accessOf } from '../src/security/access.js';
import { loadTagGraph, pilotEffectiveTags, pilotJobId } from '../src/lib/tags.js';
import { departmentsOf, jobDepartments } from '../src/lib/departments.js';

type T = Awaited<ReturnType<typeof testApp>>;
let t: T;
const at = '2026-01-05T12:00:00.000Z';
const users: number[] = [];
const docs: { id: number; kind: string; status: string; category: string | null; audience: Audience; revs: number[] }[] = [];

beforeAll(async () => {
  t = await testApp();
  const { db } = t;
  for (const [e, r, f] of [['admin', 'admin', null], ['chief', 'chief_pilot', null], ['tc', 'training_captain', 'BE20'], ['auditor', 'auditor', null], ['left', 'pilot', null]] as const) users.push(t.addUser(`${e}@x.ca`, r, f));
  const pilots = [t.addPilot('A B', ['BE20 Captain']), t.addPilot('C D', ['C550 F/O']), t.addPilot('E F', []), t.addPilot('G H', ['Ramp Attendant']), t.addPilot('I J', ['BE20'])];
  users.push(...pilots.map((p) => p.uid));
  db.prepare("UPDATE users SET status = 'disabled' WHERE email = 'left@x.ca'").run();
  db.prepare("UPDATE pilots SET status = 'offboarded' WHERE id = ?").run(pilots[4].pid);
  db.prepare("INSERT INTO user_roles (user_id, role) VALUES (?, 'training_captain')").run(pilots[1].uid); // two kinds of access
  db.prepare("INSERT INTO pilots (user_id, name, folder) VALUES (?, 'chief', 'chief')").run(users[1]);
  db.prepare("INSERT INTO reading_files (sha256, data_enc, size, pages, filename, created_at) VALUES ('x', '', 0, 3, 'x.pdf', ?)").run(at);
  const dept = (db.prepare('SELECT department_id AS d FROM department_jobs WHERE job_id = ?').get(t.tagId('Ramp Attendant')) as { d: number }).d;
  const audiences: Audience[] = [
    { kind: 'everyone', roles: [], tags: [] }, { kind: 'roles', roles: ['pilot'], tags: [] }, { kind: 'roles', roles: ['training_captain', 'admin'], tags: [] },
    { kind: 'tags', roles: [], tags: [t.tagId('BE20')] }, { kind: 'departments', roles: [], tags: [], departments: [dept] },
  ];
  for (const audience of audiences) for (const kind of ['sign', 'reference']) for (const category of ['Memo', 'Manual']) for (const status of ['published', 'archived', 'draft']) {
    const id = Number(db.prepare(`INSERT INTO reading_docs (title, kind, audience, remind_before, status, created_at, updated_at, category) VALUES ('d', ?, ?, '[]', ?, ?, ?, ?)`).run(kind, JSON.stringify(audience), status === 'draft' ? 'draft' : 'published', at, at, category).lastInsertRowid);
    const rev = (published: string | null) => Number(db.prepare("INSERT INTO reading_revisions (doc_id, rev, file_sha256, pages, resign, created_at, published_at) VALUES (?, 'r', 'x', 3, 0, ?, ?)").run(id, at, published).lastInsertRowid);
    docs.push({ id, kind, status, category, audience, revs: status === 'draft' ? [rev(null)] : [rev(at), rev(at), rev(null)] });
  }
  sync(db);
  const view = db.prepare('INSERT INTO reading_views (revision_id, user_id, page, at, seconds) VALUES (?,?,?,?,?)');
  for (const d of docs) for (const [i, u] of users.entries()) for (let p = 1; p <= i % 4; p++) for (const s of [0, i % 3]) view.run(d.revs.at(-2) ?? d.revs[0], u, p, `2026-01-0${1 + ((p + i) % 8)}T12:00:00.000Z`, s);
  db.prepare("UPDATE reading_assignments SET signed_at = ?, statement = 'x' WHERE id % 3 = 0").run(at);
  for (const d of docs) if (d.status === 'archived') db.prepare("UPDATE reading_docs SET status = 'archived' WHERE id = ?").run(d.id);
  sync(db);
});
afterAll(async () => { await t.close(); });

/** One person, looked up alone with the same functions the rest of PTR uses. */
function alone(userId: number) {
  const { db } = t;
  const u = db.prepare('SELECT status FROM users WHERE id = ?').get(userId) as { status: string };
  const p = db.prepare("SELECT id FROM pilots WHERE user_id = ? AND status = 'active'").get(userId) as { id: number } | undefined;
  const g = loadTagGraph(db);
  const tags = p ? pilotEffectiveTags(db, p.id, g) : new Set<number>();
  const roles = new Set(accessOf(db, userId).roles);
  if (p && tags.has(pilotJobId(g)!)) roles.add('pilot'); else roles.delete('pilot');
  if (u.status === 'disabled' || roles.has('auditor') || (!roles.size && !p)) return undefined;
  return { roles, tags, departments: departmentsOf(jobDepartments(db), tags) };
}

describe('required reading, looked up together', () => {
  it('finds the same people, roles, tags and departments', () => {
    const all = new Map(people(t.db).map((p) => [p.id, p]));
    for (const u of users) {
      const want = alone(u);
      for (const got of [all.get(u), people(t.db, u)[0]]) expect(got && { roles: new Set(got.roles), tags: got.tags, departments: got.departments }, `user ${u}`).toEqual(want);
    }
    expect(people(t.db, 999_999)).toEqual([]);
  });

  it('gives every person the right answer for every revision of every document', () => {
    const { db } = t;
    const counts = { sign: 0, read: 0, no: 0 };
    for (const u of users) for (const d of docs) for (const r of d.revs) for (const staff of [true, false]) {
      const me = alone(u);
      const forMe = !!me && inAudience(me as any, d.audience);
      const mine = db.prepare('SELECT revision_id, signed_at, withdrawn_at FROM reading_assignments WHERE user_id = ? AND doc_id = ?').all(u, d.id) as { revision_id: number; signed_at: string | null; withdrawn_at: string | null }[];
      const current = d.status !== 'draft' && r === d.revs[1];
      const want = d.status === 'published' && d.kind === 'sign' && forMe && mine.some((a) => a.revision_id === r && !a.signed_at && !a.withdrawn_at) ? 'sign'
        : staff ? 'read'
        : !current ? null
        : d.status === 'archived' ? (d.category === 'Memo' && (forMe || mine.length > 0) ? 'read' : null)
        : d.kind === 'reference' ? (forMe ? 'read' : null)
        : mine.some((a) => a.signed_at) ? 'read' : null;
      expect(accessTo(db, u, r, staff), `user ${u}, document ${d.id} (${d.kind}, ${d.status}, ${d.category}, ${d.audience.kind}), revision ${r}, staff ${staff}`).toBe(want);
      counts[want ?? 'no']++;
    }
    for (const n of Object.values(counts)) expect(n).toBeGreaterThan(20); // every answer really came up
  });

  it('counts the same pages and time', () => {
    const { db } = t;
    const read = progressWhere(db, '1 = 1');
    for (const a of db.prepare('SELECT user_id, revision_id FROM reading_assignments').all() as { user_id: number; revision_id: number }[]) {
      const p = progressOf(db, a.user_id, a.revision_id);
      expect(read(a.user_id, a.revision_id)).toEqual({ pages: p.seen.length, seconds: p.seconds, firstOpened: p.firstOpened });
    }
    const cur = currentRevisions(db);
    for (const d of docs) expect(cur.get(d.id)).toEqual(currentRevision(db, d.id));
  });

  it('does not look up more when there are more people and documents', async () => {
    const admin = await t.login('admin@x.ca');
    const { db } = t;
    let n = 0;
    const counted = new WeakSet<object>();
    const prepare = db.prepare;
    (db as any).prepare = (sql: string) => {
      const s = (prepare as any)(sql);
      if (!counted.has(s)) { counted.add(s); for (const m of ['get', 'all', 'run']) { const f = s[m].bind(s); s[m] = (...a: unknown[]) => { n++; return f(...a); }; } }
      return s;
    };
    try {
      for (const u of ['/api/reading', '/api/my/reading', `/api/reading/${docs[0].id}`]) {
        await admin.get(u);
        n = 0;
        expect((await admin.get(u)).status).toBe(200);
        expect(n, u).toBeLessThan(60); // it was ten times that, and grew with every person and document
      }
    } finally { (db as any).prepare = prepare; }
  });
});
