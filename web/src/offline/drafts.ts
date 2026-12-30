// A check form being filled in, kept on this iPad as it is filled in, so nothing is lost when the examiner switches
// to another app, the iPad goes to sleep or is turned off, Safari closes the page to free memory, or the app signs out
// after the idle time. Opening the same pilot's check form again (or "Continue" on the banner) brings it all back,
// signatures included.
//
// Kept in this browser's IndexedDB, sealed (AES-GCM), like the offline kit (vault.ts):
// - filled in with no signal: with the kit's PIN key, so it opens only after the PIN;
// - filled in online: with a key made on this iPad that cannot be read out of the browser, and only shown to the
//   person who filled it in, once they are signed in.
// A draft goes when its form is signed and sent or saved to send, when the examiner presses Start again, on the
// Sign out button, with the kit (offline ones), and after DRAFT_DAYS.

export const DRAFT_DAYS = 14;
const DB = 'pb-drafts';

export type DraftMode = 'online' | 'offline';
interface Sealed { iv: Uint8Array; ct: ArrayBuffer }
interface Row { id: string; userId: number; mode: DraftMode; pilotId: number; savedAt: string; sealed: Sealed }
/** Readable without opening the draft. */
export interface DraftInfo { userId: number; mode: DraftMode; pilotId: number; savedAt: string }

function open(): Promise<IDBDatabase> {
  return new Promise((res, rej) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => { r.result.createObjectStore('keys'); r.result.createObjectStore('drafts', { keyPath: 'id' }); };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
async function tx<T>(store: string, mode: IDBTransactionMode, f: (s: IDBObjectStore) => IDBRequest<T> | void): Promise<T> {
  const db = await open();
  return new Promise((res, rej) => {
    const t = db.transaction(store, mode);
    const req = f(t.objectStore(store));
    t.oncomplete = () => { db.close(); res(req ? (req.result as T) : (undefined as T)); };
    t.onerror = () => { db.close(); rej(t.error); };
    t.onabort = () => { db.close(); rej(t.error ?? new Error('Storage refused')); };
  });
}
const has = () => typeof indexedDB !== 'undefined' && typeof crypto !== 'undefined' && !!crypto.subtle;

/** This iPad's own key for drafts filled in online: made once, kept in IndexedDB, and never readable as bytes. */
let deviceKey: Promise<CryptoKey> | null = null;
function device(): Promise<CryptoKey> {
  return (deviceKey ??= (async () => {
    const k = await tx<CryptoKey | undefined>('keys', 'readonly', (s) => s.get('device'));
    if (k) return k;
    const made = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    await tx('keys', 'readwrite', (s) => { s.put(made, 'device'); });
    return made;
  })().catch((e) => { deviceKey = null; throw e; }));
}

const draftId = (mode: DraftMode, userId: number, pilotId: number) => `${mode}:${userId}:${pilotId}`;
const fresh = (r: Row) => Date.parse(r.savedAt) > Date.now() - DRAFT_DAYS * 86_400_000;

/** One pilot's check form draft, for one person. Offline drafts need the kit's key, given here while it is unlocked:
 *  a draft can still be saved as the screen closes, after the kit locked itself. */
export function formDraft<T>(mode: DraftMode, userId: number, pilotId: number, kitKey?: CryptoKey | null) {
  const id = draftId(mode, userId, pilotId);
  const key = () => (mode === 'offline' ? (kitKey ? Promise.resolve(kitKey) : Promise.reject(new Error('locked'))) : device());
  // Saves and removals happen in the order asked: a slow save never brings back a draft removed after it.
  let queue: Promise<void> = Promise.resolve();
  const inOrder = (f: () => Promise<void>) => (queue = queue.then(f, f));
  const clear = () => inOrder(async () => {
    if (!has()) return;
    await tx('drafts', 'readwrite', (s) => { s.delete(id); }).catch(() => {});
    changed();
  });
  const save = (v: T) => inOrder(async () => {
    if (!has()) return;
    try {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv as BufferSource }, await key(), new TextEncoder().encode(JSON.stringify(v)) as BufferSource);
      const row: Row = { id, userId, mode, pilotId, savedAt: new Date().toISOString(), sealed: { iv, ct } };
      await tx('drafts', 'readwrite', (s) => { s.put(row); });
      changed();
    } catch { /* storage full or blocked: the form on screen is unchanged */ }
  });
  async function load(): Promise<(T & { savedAt: string }) | null> {
    if (!has()) return null;
    await queue;
    try {
      const r = await tx<Row | undefined>('drafts', 'readonly', (s) => s.get(id));
      if (!r) return null;
      if (!fresh(r)) { await clear(); return null; }
      const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: r.sealed.iv as BufferSource }, await key(), r.sealed.ct);
      return { ...(JSON.parse(new TextDecoder().decode(plain)) as T), savedAt: r.savedAt };
    } catch {
      // Sealed with a key that is gone (a kit saved again with a new PIN): it can never be opened.
      if (mode === 'offline' && kitKey) await clear();
      return null;
    }
  }
  return { load, save, clear };
}

/** The drafts this person has on this iPad (expired ones are removed here). */
export async function listDrafts(userId: number, mode: DraftMode): Promise<DraftInfo[]> {
  if (!has()) return [];
  try {
    const rows = await tx<Row[]>('drafts', 'readonly', (s) => s.getAll());
    const old = rows.filter((r) => !fresh(r));
    if (old.length) await tx('drafts', 'readwrite', (s) => { for (const r of old) s.delete(r.id); });
    return rows.filter((r) => fresh(r) && r.userId === userId && r.mode === mode)
      .sort((a, b) => b.savedAt.localeCompare(a.savedAt))
      .map(({ userId: u, mode: m, pilotId, savedAt }) => ({ userId: u, mode: m, pilotId, savedAt }));
  } catch { return []; }
}

/** Removes drafts: all of them (the Sign out button), or only those filled in with no signal (the kit is removed). */
export async function clearDrafts(mode?: DraftMode): Promise<void> {
  if (!has()) return;
  await tx('drafts', 'readwrite', (s) => {
    if (!mode) { s.clear(); return; }
    const r = s.getAll() as IDBRequest<Row[]>;
    r.onsuccess = () => { for (const x of r.result) if (x.mode === mode) s.delete(x.id); };
  }).catch(() => {});
  changed();
}

const listeners = new Set<() => void>();
export const onDraftsChange = (f: () => void) => { listeners.add(f); return () => { listeners.delete(f); }; };
const changed = () => listeners.forEach((f) => f());
