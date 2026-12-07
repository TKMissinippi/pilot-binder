// Nightly reconcile: the database says what should exist; SharePoint and the server copy are checked against it.
//
//   In SharePoint?  Server copy?   What happens
//   yes, matches    yes            nothing
//   missing         yes            re-uploaded from the server copy (new item id recorded), issue logged
//   changed         yes            the original is written back as the current version (SharePoint keeps the
//                                  edited one in version history), issue logged for review
//   yes, matches    missing        server copy rebuilt from SharePoint, issue logged
//   missing/changed missing        "lost": flagged on the dashboard for an administrator, nothing automatic
//   file in SharePoint the database does not know -> flagged ("unknown_remote"), never deleted
//   file of a person permanently deleted after the keeping period -> not checked; removal tried again if it failed
//
// Size is checked for every document every night; a rotating sample is also downloaded and its SHA-256
// compared, so every document gets a full content check every few weeks.
import { breathe } from './pace.js';
import fs from 'node:fs';
import type { DB } from '../db/db.js';
import { nowIso } from '../db/db.js';
import { encryptBuffer } from '../security/crypto.js';
import { audit } from '../security/audit.js';
import type { Documents, DocRow } from './documents.js';
import { STUCK_AFTER_ATTEMPTS } from './documents.js';
import { removeErasedFiles } from './removal.js';

export interface ReconcileResult {
  checked: number; deepChecked: number; repaired: number; flagged: number; unknownRemote: number; listError?: string;
}

export async function reconcile(db: DB, docs: Documents, key: Buffer, opts: { deepSample?: number } = {}): Promise<ReconcileResult> {
  const store = docs.store;
  const r: ReconcileResult = { checked: 0, deepChecked: 0, repaired: 0, flagged: 0, unknownRemote: 0 };
  const openIssue = db.prepare('SELECT id FROM storage_issues WHERE document_id IS ? AND kind = ? AND resolved_at IS NULL');
  const addIssue = (docId: number | null, kind: string, detail: string, action: string | null, autoResolved = false) => {
    if (!autoResolved && openIssue.get(docId, kind)) return; // already flagged
    db.prepare('INSERT INTO storage_issues (document_id, kind, detail, action, found_at, resolved_at) VALUES (?,?,?,?,?,?)')
      .run(docId, kind, detail, action, nowIso(), autoResolved ? nowIso() : null);
    audit(db, { actorLabel: 'system:reconcile', action: `storage.${kind}`, entity: 'document', entityId: docId == null ? undefined : String(docId), detail: action ? `${detail} -> ${action}` : detail });
    if (autoResolved) r.repaired++; else r.flagged++;
  };

  // Files of people permanently deleted after the keeping period whose removal failed (lib/removal.ts).
  try { await removeErasedFiles(db, docs); } catch { /* tried again next night */ }

  // Uploads that keep failing.
  for (const s of docs.stuck()) addIssue(s.id, 'stuck_upload', `Not yet in ${store.kind} after ${s.attempts} attempts: ${s.last_error ?? 'unknown error'}`, null);

  let remote: Awaited<ReturnType<typeof store.list>>;
  try {
    remote = await store.list();
  } catch (e) {
    r.listError = (e as Error).message;
    addIssue(null, 'check_failed', `Could not list ${store.kind}: ${r.listError}`, null);
    return r;
  }

  const rows = db.prepare("SELECT * FROM documents WHERE state = 'stored' AND store = ? AND id NOT IN (SELECT document_id FROM erased_documents) ORDER BY verified_at IS NOT NULL, verified_at, id").all(store.kind) as DocRow[];
  const deepBudget = opts.deepSample ?? Math.max(20, Math.ceil(rows.length / 28));
  const known = new Set<string>();

  for (const d of rows) {
    await breathe(); // let people's requests through between documents
    r.checked++;
    known.add(d.storage_ref);
    const item = remote.get(d.storage_ref);
    let remoteOk = !!item && (d.stored_size == null || item.size === d.stored_size);
    let remoteProblem: 'missing_remote' | 'changed_remote' | null = !item ? 'missing_remote' : remoteOk ? null : 'changed_remote';

    // Rotating full-content check (oldest-verified first).
    if (remoteOk && r.deepChecked < deepBudget) {
      r.deepChecked++;
      try {
        await docs.readPrimary(d);
        db.prepare('UPDATE documents SET verified_at = ? WHERE id = ?').run(nowIso(), d.id);
      } catch {
        remoteOk = false;
        remoteProblem = 'changed_remote';
      }
    }

    const mirror = docs.keepMirror ? docs.readMirror(d) : null;

    if (remoteOk) {
      if (docs.keepMirror && !mirror) {
        // Rebuild the server copy from SharePoint.
        try {
          const plain = await docs.readPrimary(d);
          fs.writeFileSync(docs.mirrorPath(d.id), encryptBuffer(key, plain), { mode: 0o600 });
          db.prepare('UPDATE documents SET mirrored = 1 WHERE id = ?').run(d.id);
          addIssue(d.id, 'missing_mirror', 'Server copy was missing or damaged', 'rebuilt from SharePoint', true);
        } catch (e) {
          addIssue(d.id, 'missing_mirror', `Server copy missing and could not be rebuilt: ${(e as Error).message}`, null);
        }
      }
      continue;
    }

    if (!mirror) {
      addIssue(d.id, 'lost', `${remoteProblem === 'missing_remote' ? 'Missing from' : 'Changed in'} ${store.kind} and no good server copy exists`, null);
      continue;
    }
    const bytes = store.appEncrypts ? encryptBuffer(key, mirror) : mirror;
    try {
      if (remoteProblem === 'missing_remote') {
        const [pilotFolder, sectionFolder] = docs.folderFor(d);
        const res = await store.put({ folder: [pilotFolder, sectionFolder], filename: `${d.id}-${d.filename}`.replace(/(\.[a-z0-9]+)$/i, `-restored-${Date.now()}$1`), data: bytes, mime: d.mime });
        db.prepare('UPDATE documents SET storage_ref = ?, remote_path = ?, remote_url = ?, stored_size = ?, verified_at = ? WHERE id = ?')
          .run(res.ref, res.remotePath ?? null, res.url ?? null, bytes.length, nowIso(), d.id);
        addIssue(d.id, 'missing_remote', `Was deleted or moved out of the binder folder in ${store.kind}`, 're-uploaded from the server copy', true);
      } else {
        const res = await store.replace(d.storage_ref, bytes);
        db.prepare('UPDATE documents SET stored_size = ?, verified_at = ?, remote_url = COALESCE(?, remote_url) WHERE id = ?').run(bytes.length, nowIso(), res.url ?? null, d.id);
        // A change made directly in SharePoint is worth a person's look even though it was undone.
        addIssue(d.id, 'changed_remote', `Was edited directly in ${store.kind}; the approved original was restored as the current version (the edit is kept in version history)`, 'restored original', false);
      }
    } catch (e) {
      addIssue(d.id, remoteProblem!, `Repair failed: ${(e as Error).message}`, null);
    }
  }

  // Files in the binder area that the database does not know about (e.g. dropped in by hand). Flag, never delete.
  for (const [ref, item] of remote) {
    if (known.has(ref)) continue;
    const isOurs = db.prepare('SELECT 1 FROM documents WHERE storage_ref = ?').get(ref);
    if (isOurs) continue;
    r.unknownRemote++;
    if (!db.prepare("SELECT 1 FROM storage_issues WHERE kind = 'unknown_remote' AND detail LIKE ? AND resolved_at IS NULL").get(`%${item.path}`))
      addIssue(null, 'unknown_remote', `File not added through the binder: ${item.path}`, null);
  }

  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('reconcile.last', ?)").run(JSON.stringify({ at: nowIso(), ...r }));
  return r;
}

export function openStorageIssues(db: DB) {
  return db.prepare(`SELECT si.*, d.filename, d.pilot_id, p.name AS pilot_name FROM storage_issues si
    LEFT JOIN documents d ON d.id = si.document_id LEFT JOIN pilots p ON p.id = d.pilot_id
    WHERE si.resolved_at IS NULL ORDER BY si.found_at DESC`).all();
}

