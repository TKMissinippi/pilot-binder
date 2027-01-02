// Who may open which document, on all five ways to one (open, search, book view, audit pack, history), for every kind
// of access; and that the checks a busy screen gathers once (Policy.gather, documentOpener) answer exactly as the
// ones that ask the database every time.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import { testApp, pdfBytes } from './helpers/app.js';
import { makeActor, makePolicy, type Action, type Actor, type Checks } from '../src/security/permissions.js';
import { actorFor } from '../src/security/access.js';
import { LEVEL_ROLES, RULES, setLevels } from '../src/security/levels.js';
import { documentOpener, mayOpenDocument } from '../src/lib/formFlow.js';
import { saveText } from '../src/lib/doctext.js';
import { updateSettings } from '../src/lib/settings.js';
import { buildAuditPack } from '../src/lib/auditpack.js';

type T = Awaited<ReturnType<typeof testApp>>;
let t: T;
const items: Record<string, number> = {};
const docs: Record<string, number> = {};
const users: Record<string, number> = {};
let pat: ReturnType<T['addPilot']>, lee: ReturnType<T['addPilot']>;
const at = '2026-06-01T12:00:00.000Z';

beforeAll(async () => {
  t = await testApp();
  const { db } = t;
  for (const [name, role, fleet] of [['admin', 'admin', null], ['chief', 'chief_pilot', null], ['captain', 'training_captain', 'BE20'], ['other', 'training_captain', 'C550'], ['auditor', 'auditor', null]] as const) users[name] = t.addUser(`${name}@x.ca`, role, fleet);
  const all = ['BE20 Captain', 'C550 Captain'];
  items.ppc = t.addItem('BE20 PPC', { any: ['BE20 Captain'] });
  items.c550 = t.addItem('C550 PPC', { section: '17', any: ['C550 Captain'] });
  items.general = t.addItem('Winter course', { section: '05' });
  items.medical = t.addItem('Medical paper', { section: '03', rule: 'document', any: all, personal: true });
  items.safety = t.addItem('Safety course', { section: '02', any: all });
  items.formed = t.addItem('Formed check', { any: all });
  pat = t.addPilot('Pat One', ['BE20 Captain']); lee = t.addPilot('Lee Two', ['C550 Captain']);
  users.pat = pat.uid; users.lee = lee.uid;
  for (const p of [pat, lee]) for (const i of Object.values(items)) db.prepare("INSERT INTO assignments (pilot_id, item_id, status, assigned_at) VALUES (?, ?, 'active', 'x')").run(p.pid, i);

  const file = async (name: string, pid: number, by: number, on: [string, string][] = []) => {
    const d = t.ctx.docs.stage({ pilotId: pid, sectionId: null, filename: `${name}.pdf`, data: pdfBytes(), uploadedBy: by });
    await t.ctx.docs.flush(d.id);
    saveText(db, t.cfg.masterKey, d.id, { pages: [{ w: 612, h: 792, source: 'ocr', words: [{ t: 'findme', x: 1, y: 700, w: 9, h: 10 }] }], confidence: 90 });
    for (const [item, status] of on) db.prepare("INSERT INTO records (pilot_id, item_id, completed_on, status, document_id, entered_by, created_at) VALUES (?,?,'2026-05-01',?,?,?,?)").run(pid, items[item], status, d.id, users.admin, at);
    docs[name] = d.id;
    return d.id;
  };
  await file('ppc', pat.pid, users.admin, [['ppc', 'approved']]);
  await file('general', pat.pid, users.admin, [['general', 'approved']]);
  await file('medical', pat.pid, pat.uid, [['medical', 'approved']]);
  await file('safety', pat.pid, pat.uid, [['safety', 'approved']]);
  await file('c550', lee.pid, users.admin, [['c550', 'approved']]);
  // One scan attached to two records: a check a captain may see, and a medical.
  await file('mixed', pat.pid, users.admin, [['ppc', 'superseded'], ['medical', 'superseded']]);
  // No record: who uploaded it decides for a training captain.
  await file('looseAdmin', pat.pid, users.admin);
  await file('looseCaptain', pat.pid, users.captain);
  // Filed from a form that only its training captains (and admins) may see: on a record, waiting, and not passed.
  const wf = (view: object) => JSON.stringify({ steps: [{ name: 'Examiner', who: { roles: ['admin'] } }], view, rules: { notAboutSelf: true, differentPeople: true } });
  const form = (name: string, view: object) => {
    const id = Number(db.prepare("INSERT INTO form_templates (name, fields, current_version) VALUES (?, '[]', 1)").run(name).lastInsertRowid);
    db.prepare("INSERT INTO form_template_versions (template_id, version, name, fields, workflow, published_at) VALUES (?, 1, ?, '[]', ?, ?)").run(id, name, wf(view), at);
    return id;
  };
  const sign = (tmpl: number, doc: number, data: object, col = 'document_id') => db.prepare(`INSERT INTO form_submissions (template_id, template_version, pilot_id, data, status, step, ${col}, created_by, created_at) VALUES (?, 1, ?, ?, 'signed', NULL, ?, ?, ?)`).run(tmpl, pat.pid, JSON.stringify(data), doc, users.admin, at);
  const captains = form('For captains', { roles: ['training_captain'] });
  const byTag = form('By tag', { roles: [], tags: [t.tagId('BE20 Captain')] });
  sign(captains, await file('formFiled', pat.pid, users.admin, [['formed', 'approved']]), { result: 'pass' });
  sign(captains, await file('formWaiting', pat.pid, users.admin, [['formed', 'pending']]), { result: 'pass' });
  sign(captains, await file('formFailed', pat.pid, users.admin), { result: 'fail', itemId: items.formed, completedOn: '2026-05-02' });
  sign(byTag, await file('formByTag', pat.pid, users.admin, [['general', 'superseded']]), { result: 'pass' });
  sign(byTag, await file('formSent', pat.pid, users.admin), { result: 'pass' }, 'sent_document_id');
});
afterAll(async () => { await t.close(); });
beforeEach(() => {
  updateSettings(t.db, { pilotsCurrencyOnly: true });
  t.db.prepare("DELETE FROM settings WHERE key = 'access.levels'").run();
});

const ACTIONS: Action[] = ['settings.manage', 'users.manage', 'tags.manage', 'training.manage', 'reminders.manage', 'import.run', 'backscan.run', 'pilots.list', 'pilots.onboard', 'pilots.offboard', 'pilots.editTags',
  'pilot.view', 'pilot.viewProfile', 'pilot.editProfile', 'pilot.approveProfile', 'record.view', 'record.create', 'record.approve', 'record.override', 'record.markNa', 'document.view', 'document.upload',
  'dashboard.view', 'currency.view', 'auditpack.export', 'audit.view', 'form.fill', 'form.sign', 'form.approve', 'reading.manage', 'reading.view', 'calendar.view', 'calendar.edit', 'rotations.manage'];

function actors(): Actor[] {
  return [...Object.values(users).map((id) => actorFor(t.db, id)),
    makeActor({ id: pat.uid, name: 'Pat', roles: ['training_captain'], fleets: ['BE20', 'C550'], pilotId: pat.pid }),
    makeActor({ id: pat.uid, name: 'Pat', roles: ['chief_pilot', 'training_captain'], fleets: ['C550'], pilotId: pat.pid }),
    makeActor({ id: lee.uid, name: 'Lee', roles: ['admin'], pilotId: lee.pid }),
    makeActor({ id: 999, name: 'No aircraft', roles: ['training_captain'] })];
}
/** Every question the rules can be asked about these people, pilots, items and documents. */
function everyAnswer(policyFor: (a: Actor) => Checks, openFor: (a: Actor) => (id: number | null) => boolean) {
  const out: Record<string, boolean> = {};
  const pilots = [undefined, pat.pid, lee.pid, 9999]; const its = [undefined, ...Object.values(items), 9999];
  actors().forEach((a, n) => {
    const p = policyFor(a); const open = openFor(a); const sees = p.captainItems(a);
    for (const id of [...Object.values(docs), 9999, null]) out[`${n} opens ${id}`] = open(id);
    for (const i of its) if (i) out[`${n} captain item ${i}`] = sees(i);
    for (const pilotId of pilots) {
      if (pilotId) {
        out[`${n} currency ${pilotId}`] = p.currencyOnly(a, pilotId);
        for (const set of [[], [items.ppc], [items.ppc, items.medical], [items.general, items.safety], [items.medical]]) out[`${n} docs ${pilotId} ${set}`] = p.canSeeDocumentOf(a, pilotId, set);
      }
      for (const itemId of its) for (const action of ACTIONS) for (const by of pilotId ? [0, a.id, users.admin] : [0])
        out[`${n} ${action} ${pilotId} ${itemId} ${by}`] = p.can(a, action, { pilotId, itemId, ...(by ? { record: { entered_by: by, pilot_id: pilotId! } } : {}) });
    }
  });
  return out;
}

describe('checks gathered once for a request', () => {
  const settings: [string, () => void][] = [
    ['as installed', () => {}],
    ['pilots see their documents', () => updateSettings(t.db, { pilotsCurrencyOnly: false })],
    // Every choice on the Access levels page at its least, then at its most.
    ...(['least', 'most'] as const).map((end): [string, () => void] => [`access levels at their ${end}`, () => {
      updateSettings(t.db, { pilotsCurrencyOnly: false });
      for (const role of LEVEL_ROLES) setLevels(t.db, role, Object.fromEntries(RULES.flatMap((r) => { const c = r.roles[role].choices; return c ? [[r.key, end === 'least' ? c[0] : c.at(-1)!]] : []; })));
    }]),
  ];
  for (const [name, set] of settings) it(`answer as the ones that ask every time: ${name}`, () => {
    set();
    const live = makePolicy(t.db);
    const asked = everyAnswer(() => live, (a) => (id) => mayOpenDocument(t.db, live, a, id));
    if (process.env.PB_ANSWERS) fs.writeFileSync(`${process.env.PB_ANSWERS}-${name.replace(/\W/g, '_')}.json`, JSON.stringify(asked, null, 1));
    const look = live.gather();
    const gathered = everyAnswer(() => look, (a) => documentOpener(t.db, look, a, [...Object.values(docs), 9999]));
    expect(Object.keys(asked).length).toBeGreaterThan(5000);
    expect(gathered).toEqual(asked);
    // A document nobody listed is looked up, not refused or allowed unseen.
    for (const a of actors()) expect(documentOpener(t.db, look, a, [])(docs.medical)).toBe(mayOpenDocument(t.db, live, a, docs.medical));
  });
});

// What each person gets, written out. Everything not listed is refused.
const SEES: Record<string, string[]> = {
  admin: ['ppc', 'general', 'medical', 'safety', 'mixed', 'looseAdmin', 'looseCaptain', 'formFiled', 'formWaiting', 'formFailed', 'formByTag', 'formSent', 'c550'],
  // The forms here are for captains: a chief pilot sees the waiting one only because it is theirs to approve.
  chief: ['ppc', 'general', 'medical', 'safety', 'mixed', 'looseAdmin', 'looseCaptain', 'formWaiting', 'c550'],
  captain: ['ppc', 'general', 'safety', 'looseCaptain', 'formFiled', 'formWaiting'],
  other: ['c550'],
  auditor: ['ppc', 'general', 'medical', 'safety', 'mixed', 'looseAdmin', 'looseCaptain', 'c550'],
  pat: [], // pilots see only how current they are, unless an admin turns that off
};
const named = (ids: Iterable<number>) => { const s = new Set(ids); return Object.keys(docs).filter((n) => s.has(docs[n])).sort(); };
const login = (who: string) => t.login(who === 'pat' ? pat.email : `${who}@x.ca`);
const bookDocs = (b: any) => [...b.sections.flatMap((s: any) => s.items.flatMap((i: any) => i.documents)), ...b.other].map((d: any) => d.id);

describe('the five ways to a document', () => {
  for (const [who, may] of Object.entries(SEES)) it(`${who}: only what they may see, whichever way they go`, async () => {
    const c = await login(who);
    const opened: number[] = [];
    for (const id of Object.values(docs)) { const r = await c.get(`/api/documents/${id}`); expect([200, 403]).toContain(r.status); if (r.status === 200) opened.push(id); }
    expect(named(opened)).toEqual([...may].sort());

    // Search finds the same ones (a copy sent to be signed is not a filed document, so it is never found).
    const found = await c.get('/api/documents/search?q=findme');
    if (who === 'pat') expect(found.status).toBe(403);
    else expect(named(found.body.results.map((r: any) => r.id))).toEqual(may.filter((n) => n !== 'formSent').sort());

    for (const p of [pat, lee]) {
      // The binder, the book and the history never offer one they can't open, by link or by name.
      const binder = await c.get(`/api/pilots/${p.pid}`), book = await c.get(`/api/pilots/${p.pid}/book`);
      const shown = [
        ...(binder.status === 200 ? [...binder.body.sections.flatMap((s: any) => s.items.flatMap((i: any) => [i.record?.documentId, ...i.failedChecks.map((f: any) => f.documentId)])), ...binder.body.other.map((d: any) => d.id)] : []),
        ...(book.status === 200 ? bookDocs(book.body) : []),
      ];
      for (const i of Object.values(items)) { const h = await c.get(`/api/pilots/${p.pid}/items/${i}/history`); if (h.status === 200) shown.push(...h.body.map((r: any) => r.document_id)); else expect(h.status).toBe(403); }
      expect(named(shown).filter((n) => !may.includes(n))).toEqual([]);
      const text = JSON.stringify([binder.body, book.body]);
      for (const n of Object.keys(docs).filter((n) => !may.includes(n))) expect(text, `${who} is told about ${n}`).not.toContain(`${n}.pdf`);
    }
    // The audit pack: only for those who may export one, and never for a training captain or a pilot.
    const pack = await c.get(`/api/pilots/${pat.pid}/audit-pack.pdf`);
    expect(pack.status).toBe(['admin', 'chief', 'auditor'].includes(who) ? 200 : 403);
  }, 60_000);

  it('the audit pack opens only the documents its reader may open', async () => {
    for (const who of ['admin', 'chief', 'auditor']) {
      const read: number[] = [];
      const ctx = { ...t.ctx, docs: { ...t.ctx.docs, read: (id: number) => { read.push(id); return t.ctx.docs.read(id); } } };
      await buildAuditPack(ctx as any, pat.pid, { withDocuments: true, generatedBy: who, actor: actorFor(t.db, users[who]), history: true });
      expect(named(read), who).toEqual(SEES[who].filter((n) => n !== 'c550' && n !== 'formSent').sort());
    }
  }, 60_000);

  it('a pilot allowed to see their documents gets the ones they supply, never the office’s', async () => {
    updateSettings(t.db, { pilotsCurrencyOnly: false });
    const c = await login('pat');
    const opened: number[] = [];
    for (const id of Object.values(docs)) if ((await c.get(`/api/documents/${id}`)).status === 200) opened.push(id);
    expect(named(opened)).toEqual(['medical', 'safety']);
    expect(named(bookDocs((await c.get(`/api/pilots/${pat.pid}/book`)).body))).toEqual(['medical', 'safety']);
    expect((await c.get(`/api/pilots/${lee.pid}/book`)).status).toBe(403);
  });
});

describe('taking access away', () => {
  it('applies to the very next request on every screen that gathers its checks', async () => {
    const { db } = t;
    const c = await login('captain');
    const list = async () => (await c.get('/api/pilots')).body.map((p: any) => p.name);
    const ppc = async () => bookDocs((await c.get(`/api/pilots/${pat.pid}/book`)).body ?? {});
    expect(await list()).toEqual(['Pat One']);
    expect(await ppc()).toContain(docs.ppc);
    // The item becomes a personal one: gone from the list, the book and search, with the same sign-in.
    db.prepare('UPDATE training_items SET personal = 1 WHERE id = ?').run(items.ppc);
    expect(await ppc()).not.toContain(docs.ppc);
    expect((await c.get('/api/documents/search?q=findme')).body.results.map((r: any) => r.id)).not.toContain(docs.ppc);
    db.prepare('UPDATE training_items SET personal = 0 WHERE id = ?').run(items.ppc);
    expect(await ppc()).toContain(docs.ppc);
    // Their aircraft is changed.
    db.prepare("UPDATE users SET fleet = 'C550' WHERE id = ?").run(users.captain);
    expect(await list()).toEqual(['Lee Two']);
    expect((await c.get(`/api/pilots/${pat.pid}/book`)).status).toBe(403);
    db.prepare("UPDATE users SET fleet = 'BE20' WHERE id = ?").run(users.captain);
  });
});

describe('the Binders list', () => {
  it('makes the same number of lookups however many people are in it', async () => {
    const proto = Object.getPrototypeOf(t.db.prepare('SELECT 1'));
    const before = { get: proto.get, all: proto.all, run: proto.run };
    let n = 0;
    for (const m of ['get', 'all', 'run'] as const) proto[m] = function (...a: unknown[]) { n++; return before[m].apply(this, a); };
    try {
      for (const who of ['admin', 'captain']) {
        const c = await login(who);
        const count = async () => { await c.get('/api/pilots'); n = 0; await c.get('/api/pilots'); return n; };
        const few = await count();
        for (let i = 0; i < 5; i++) {
          const p = t.addPilot(`More ${who} ${i}`, ['BE20 Captain']);
          for (const it of Object.values(items)) {
            t.db.prepare("INSERT INTO assignments (pilot_id, item_id, status, assigned_at) VALUES (?, ?, 'active', 'x')").run(p.pid, it);
            t.db.prepare("INSERT INTO records (pilot_id, item_id, completed_on, status, document_id, entered_by, created_at) VALUES (?,?,'2026-05-01','approved',?,?,?)").run(p.pid, it, docs.general, users.admin, at);
          }
        }
        expect(await count()).toBe(few);
      }
    } finally { Object.assign(proto, before); }
  });
});
