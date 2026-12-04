// What the phone keeps between visits, and why:
//  - the last expiry list (dates only, no documents), so the app opens instantly and still shows dates with no signal;
//  - an unsent scan (the page images), so a dropped connection, a phone call or a sign-in timeout never loses work.
// Both are removed on sign-out. Phones may clear this storage on their own, so it is a convenience, not a backup.
import type { MyBinder } from './api';

const BINDER_KEY = 'pb.pilot.binder';

export function saveBinder(userId: number, name: string, b: MyBinder) {
  try { localStorage.setItem(BINDER_KEY, JSON.stringify({ userId, name, at: new Date().toISOString(), b })); } catch { /* storage full or blocked */ }
}
export function loadBinder(userId?: number): { at: string; b: MyBinder; userId: number; name: string } | null {
  try {
    const v = JSON.parse(localStorage.getItem(BINDER_KEY) ?? 'null');
    return v && (userId == null || v.userId === userId) ? v : null;
  } catch { return null; }
}

export interface DraftPage { id: string; blob: Blob; w: number; h: number }
export interface Draft { userId: number; pages: DraftPage[]; itemId: number | null; savedAt: string }

function idb(): Promise<IDBDatabase> {
  return new Promise((res, rej) => {
    const r = indexedDB.open('pb-pilot', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('drafts');
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
async function tx<T>(mode: IDBTransactionMode, f: (s: IDBObjectStore) => IDBRequest<T> | void): Promise<T | undefined> {
  const db = await idb();
  return new Promise((res, rej) => {
    const t = db.transaction('drafts', mode);
    const req = f(t.objectStore('drafts'));
    t.oncomplete = () => { db.close(); res(req ? (req.result as T) : undefined); };
    t.onerror = () => { db.close(); rej(t.error); };
  });
}
export const saveDraft = (d: Draft) => tx('readwrite', (s) => { s.put(d, 'scan'); }).catch(() => {});
export const loadDraft = (userId: number) => tx<Draft>('readonly', (s) => s.get('scan')).then((d) => (d && d.userId === userId && d.pages.length ? d : null)).catch(() => null);
export const clearDraft = () => tx('readwrite', (s) => { s.delete('scan'); }).catch(() => {});

export async function clearAll() {
  try { localStorage.removeItem(BINDER_KEY); } catch { /* ignore */ }
  await clearDraft();
}
