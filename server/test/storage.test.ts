import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { openMemoryDb, type DB } from '../src/db/db.js';
import { SharePointStore } from '../src/storage/sharepoint.js';
import { LocalStore } from '../src/storage/local.js';
import { makeDocuments, type Documents } from '../src/lib/documents.js';
import { reconcile, openStorageIssues } from '../src/lib/reconcile.js';
import { verifyAuditChain } from '../src/security/audit.js';
import { startFakeGraph } from './helpers/fakeGraph.js';

const key = crypto.randomBytes(32);
// Random filler with every "/" removed, so no run can contain something that looks like a PDF name by chance
// (that made the large-file test fail about one run in eight).
const pdf = (n = 2000) => { const body = crypto.randomBytes(n); for (let i = 0; i < n; i++) if (body[i] === 0x2f) body[i] = 0x20; return Buffer.concat([Buffer.from('%PDF-1.7\n'), body]); };
const noSleep = async () => {};

function seed(db: DB) {
  db.prepare("INSERT INTO users (id, email, name, role, status) VALUES (1, 'a@x', 'Admin', 'admin', 'active')").run();
  db.prepare("INSERT INTO pilots (id, name, folder) VALUES (1, 'Jordan Smith', 'Smith_Jordan')").run();
  return { pilotId: 1, sectionId: (db.prepare("SELECT id FROM sections WHERE num = '07'").get() as { id: number } | undefined)?.id ?? 1 };
}

describe('SharePoint store with server copy', () => {
  let g: Awaited<ReturnType<typeof startFakeGraph>>;
  let db: DB; let dir: string; let docs: Documents; let ids: ReturnType<typeof seed>;
  beforeEach(async () => {
    g = await startFakeGraph();
    db = openMemoryDb();
    ids = seed(db);
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-'));
    docs = makeDocuments({ db, dataDir: dir, key, store: new SharePointStore(g.options(), noSleep) });
  });
  afterEach(async () => { await g.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  it('uploads into the pilot and section folder, keeps an encrypted server copy and reads back', async () => {
    const data = pdf();
    const { id } = docs.stage({ pilotId: ids.pilotId, sectionId: ids.sectionId, filename: 'medical scan.pdf', data, uploadedBy: 1 });
    expect(await docs.flush(id)).toBe(true);
    const row = db.prepare('SELECT * FROM documents WHERE id = ?').get(id) as any;
    expect(row.state).toBe('stored');
    expect(row.remote_path).toMatch(/^Pilot Binders\/Smith_Jordan\/\d\d .+\/1-medical scan\.pdf$/);
    expect(row.mirrored).toBe(1);
    const mirror = fs.readFileSync(docs.mirrorPath(id));
    expect(mirror.includes(data.subarray(0, 64))).toBe(false); // server copy is encrypted
    expect(g.items.get(row.storage_ref)!.data!.equals(data)).toBe(true); // readable PDF in SharePoint by default
    const back = await docs.read(id);
    expect(back!.data.equals(data)).toBe(true);
    expect(back!.source).toBe('primary');
    expect(g.state.lastTokenBody).toContain('scope=https%3A%2F%2Fgraph.microsoft.com%2F.default');
  });

  it('uses an upload session with 320 KiB-multiple chunks for large files', async () => {
    const data = pdf(11 * 1024 * 1024);
    const { id } = docs.stage({ pilotId: 1, sectionId: null, filename: 'big.pdf', data, uploadedBy: 1 });
    expect(await docs.flush(id)).toBe(true);
    const row = db.prepare('SELECT * FROM documents WHERE id = ?').get(id) as any;
    expect(g.items.get(row.storage_ref)!.data!.equals(data)).toBe(true);
    expect(g.state.requests.filter((r) => r.startsWith('PUT /upload/')).length).toBe(3);
  });

  it('can encrypt files before they reach SharePoint when configured', async () => {
    docs = makeDocuments({ db, dataDir: dir, key, store: new SharePointStore(g.options({ encryptFiles: true }), noSleep) });
    const data = pdf();
    const { id } = docs.stage({ pilotId: 1, sectionId: null, filename: 'x.pdf', data, uploadedBy: 1 });
    await docs.flush(id);
    const row = db.prepare('SELECT * FROM documents WHERE id = ?').get(id) as any;
    expect(g.items.get(row.storage_ref)!.data!.subarray(0, 4).toString()).toBe('PBE1');
    expect((await docs.read(id))!.data.equals(data)).toBe(true);
  });

  it('retries after throttling', async () => {
    g.state.failNext429 = 2;
    const { id } = docs.stage({ pilotId: 1, sectionId: null, filename: 'x.pdf', data: pdf(), uploadedBy: 1 });
    expect(await docs.flush(id)).toBe(true);
  });

  it('queues uploads while SharePoint is down and sends them later', async () => {
    g.state.down = true;
    const data = pdf();
    const { id } = docs.stage({ pilotId: 1, sectionId: null, filename: 'x.pdf', data, uploadedBy: 1 });
    expect(await docs.flush(id)).toBe(false);
    expect((await docs.read(id))!.source).toBe('staging'); // still viewable
    g.state.down = false;
    const r = await docs.flushPending();
    expect(r.stored).toBe(1);
    expect((db.prepare('SELECT state FROM documents WHERE id = ?').get(id) as any).state).toBe('stored');
  });

  it('serves the server copy when SharePoint is unreachable', async () => {
    const data = pdf();
    const { id } = docs.stage({ pilotId: 1, sectionId: null, filename: 'x.pdf', data, uploadedBy: 1 });
    await docs.flush(id);
    g.state.down = true;
    const back = await docs.read(id);
    expect(back!.source).toBe('mirror');
    expect(back!.data.equals(data)).toBe(true);
  });

  it('rejects files that are not really PDF, JPEG or PNG', () => {
    expect(() => docs.stage({ pilotId: 1, sectionId: null, filename: 'evil.pdf', data: Buffer.from('MZ\x90\x00 not a pdf'), uploadedBy: 1 })).toThrow(/Only PDF/);
  });

  describe('nightly reconcile', () => {
    async function stored() {
      const data = pdf();
      const { id } = docs.stage({ pilotId: 1, sectionId: ids.sectionId, filename: 'a.pdf', data, uploadedBy: 1 });
      await docs.flush(id);
      return { id, data, row: () => db.prepare('SELECT * FROM documents WHERE id = ?').get(id) as any };
    }

    it('finds nothing when everything matches', async () => {
      await stored();
      const r = await reconcile(db, docs, key);
      expect(r).toMatchObject({ checked: 1, repaired: 0, flagged: 0, unknownRemote: 0 });
    });

    it('re-uploads a file deleted in SharePoint from the server copy', async () => {
      const d = await stored();
      g.items.delete(d.row().storage_ref);
      const r = await reconcile(db, docs, key);
      expect(r.repaired).toBe(1);
      expect(g.items.get(d.row().storage_ref)!.data!.equals(d.data)).toBe(true);
      expect((await docs.read(d.id))!.source).toBe('primary');
    });

    it('restores the original over an edit made directly in SharePoint and flags it for review', async () => {
      const d = await stored();
      const item = g.items.get(d.row().storage_ref)!;
      item.data = Buffer.concat([item.data!.subarray(0, 100), Buffer.from('tampered'), item.data!.subarray(108)]); // same size
      const r = await reconcile(db, docs, key);
      expect(r.flagged).toBe(1);
      expect(item.data!.equals(d.data)).toBe(true);
      expect(item.versions).toBe(2); // the edit is kept in version history
      expect(openStorageIssues(db)).toHaveLength(1);
    });

    it('rebuilds a missing server copy from SharePoint', async () => {
      const d = await stored();
      fs.rmSync(docs.mirrorPath(d.id));
      const r = await reconcile(db, docs, key);
      expect(r.repaired).toBe(1);
      expect(docs.readMirror(d.row())!.equals(d.data)).toBe(true);
    });

    it('flags a document lost from both places without guessing', async () => {
      const d = await stored();
      g.items.delete(d.row().storage_ref);
      fs.rmSync(docs.mirrorPath(d.id));
      const r = await reconcile(db, docs, key);
      expect(r.flagged).toBe(1);
      expect((openStorageIssues(db)[0] as any).kind).toBe('lost');
    });

    it('flags files added to the library by hand and leaves them alone', async () => {
      await stored();
      const folder = [...g.items.values()].find((i) => i.name === 'Smith_Jordan')!;
      g.items.set('manual', { id: 'manual', name: 'dropped-in.pdf', parent: folder.id, folder: false, data: pdf(), versions: 1 });
      const r = await reconcile(db, docs, key);
      expect(r.unknownRemote).toBe(1);
      expect(g.items.has('manual')).toBe(true);
      // Flagged once, not every night.
      await reconcile(db, docs, key);
      expect(openStorageIssues(db).filter((i: any) => i.kind === 'unknown_remote')).toHaveLength(1);
      expect(verifyAuditChain(db).ok).toBe(true);
    });

    it('moves an offboarded pilot to the archive folder and documents stay readable', async () => {
      const d = await stored();
      await docs.archivePilot(1);
      expect(g.pathOf(g.items.get(d.row().storage_ref)!)).toMatch(/^Pilot Binders\/_Offboarded\/Smith_Jordan\//);
      expect((await docs.read(d.id))!.source).toBe('primary');
    });
  });
});

describe('local encrypted store', () => {
  it('stores encrypted, survives archiving and reconciles', async () => {
    const db = openMemoryDb(); seed(db);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-'));
    const docs = makeDocuments({ db, dataDir: dir, key, store: new LocalStore(dir) });
    const data = pdf();
    const { id } = docs.stage({ pilotId: 1, sectionId: null, filename: 'x.pdf', data, uploadedBy: 1 });
    await docs.flush(id);
    const row = db.prepare('SELECT * FROM documents WHERE id = ?').get(id) as any;
    expect(fs.readFileSync(path.join(dir, 'files', row.storage_ref)).subarray(0, 4).toString()).toBe('PBE1');
    await docs.archivePilot(1);
    expect((await docs.read(id))!.data.equals(data)).toBe(true);
    expect(await reconcile(db, docs, key)).toMatchObject({ checked: 1, flagged: 0 });
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
