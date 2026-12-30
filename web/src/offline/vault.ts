// Check forms with no signal: what an examiner saves on their iPad before going where there is no signal, and the
// forms they sign there, waiting to send. Everything is kept in this browser's IndexedDB, locked with a PIN the
// examiner chooses (PBKDF2 to an AES-GCM key that never leaves memory): a lost iPad does not give away pilots'
// details or signatures. What is readable without the PIN is only whose kit it is, until when, and how many forms
// wait to send.
//
// - The kit (forms, their blank PDFs, the chosen pilots' items and prefilled answers) is removed after KIT_DAYS, on
//   signing out with the Sign out button, and after MAX_TRIES wrong PINs (each try after that waits WAIT_MIN minutes).
// - A form in the outbox is never removed on its own: it is a signed check. It goes when it is sent, or when its
//   examiner removes it on purpose.
import type { Me } from '../api';
import type { Binder, FormTemplate } from '../types';
import { clearDrafts } from './drafts';

export const KIT_DAYS = 14; // the server refuses forms older than this (routes/forms.ts OFFLINE_DAYS)
export const MAX_TRIES = 10;
const WAIT_MIN = 5;
export const PIN_RE = /^\d{6,12}$/;
const ITERATIONS = 310_000;
const DB = 'pb-offline';

export interface KitPilot { id: number; name: string; binder: Binder }
export interface Kit {
  me: Me; issuedAt: string; grades: string[]; templates: FormTemplate[]; pilots: KitPilot[];
  /** prefill[pilotId][templateId]: the answers the form fills in by itself for that pilot. */
  prefill: Record<number, Record<number, Record<string, string>>>;
}
/** Readable without the PIN. */
export interface Meta {
  userId: number; userName: string; salt: Uint8Array; check: Sealed; tries: number; waitUntil?: string;
  /** Absent when there is no kit any more, only forms waiting to send. */
  kit?: { issuedAt: string; expiresAt: string; forms: number; pilots: number };
}
interface Sealed { iv: Uint8Array; ct: ArrayBuffer }
/** What is sent for a form, as POST /forms/submissions takes it. */
export interface OutboxBody { templateId: number; version: number; pilotId: number; itemId: number | null; data: Record<string, unknown>; examinerSignature: string; candidateSignature: string | null; completedOn?: string; result?: 'pass' | 'fail'; clientId: string; filledAt: string }
export interface OutboxEntry { body: OutboxBody; form: string; pilot: string; steps: string[]; error?: string | null; tries?: number }
interface OutboxRow { clientId: string; userId: number; savedAt: string; sealed: Sealed }

// ---------- IndexedDB ----------
function open(): Promise<IDBDatabase> {
  return new Promise((res, rej) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => { r.result.createObjectStore('meta'); r.result.createObjectStore('sealed'); r.result.createObjectStore('outbox', { keyPath: 'clientId' }); };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
async function tx<T>(stores: string[], mode: IDBTransactionMode, f: (t: IDBTransaction) => IDBRequest<T> | void): Promise<T> {
  const db = await open();
  return new Promise((res, rej) => {
    const t = db.transaction(stores, mode);
    const req = f(t);
    t.oncomplete = () => { db.close(); res(req ? (req.result as T) : (undefined as T)); };
    t.onerror = () => { db.close(); rej(t.error); };
    t.onabort = () => { db.close(); rej(t.error ?? new Error('Storage refused')); };
  });
}
const get = <T>(store: string, key: IDBValidKey) => tx<T | undefined>([store], 'readonly', (t) => t.objectStore(store).get(key));
const put = (store: string, value: unknown, key?: IDBValidKey) => tx([store], 'readwrite', (t) => { t.objectStore(store).put(value, key); });
const del = (store: string, key: IDBValidKey) => tx([store], 'readwrite', (t) => { t.objectStore(store).delete(key); });

// ---------- Crypto ----------
async function derive(pin: string, salt: Uint8Array): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(pin), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', salt: salt as BufferSource, iterations: ITERATIONS, hash: 'SHA-256' }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
async function seal(key: CryptoKey, data: ArrayBuffer | Uint8Array): Promise<Sealed> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  return { iv, ct: await crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv as BufferSource }, key, data as BufferSource) };
}
const open_ = (key: CryptoKey, s: Sealed) => crypto.subtle.decrypt({ name: 'AES-GCM', iv: s.iv as BufferSource }, key, s.ct);
const sealJson = (key: CryptoKey, v: unknown) => seal(key, new TextEncoder().encode(JSON.stringify(v)));
const openJson = async <T>(key: CryptoKey, s: Sealed) => JSON.parse(new TextDecoder().decode(await open_(key, s))) as T;
const CHECK = 'pilot-binder offline kit';

// ---------- Unlocked, for this page only ----------
let unlocked: { userId: number; key: CryptoKey } | null = null;
const listeners = new Set<() => void>();
export const onVaultChange = (f: () => void) => { listeners.add(f); return () => { listeners.delete(f); }; };
const changed = () => listeners.forEach((f) => f());
export const isUnlocked = (userId?: number) => !!unlocked && (userId == null || unlocked.userId === userId);
export function lock() { unlocked = null; changed(); }
/** The kit's key while it is unlocked, for a form being filled in to keep its answers sealed (drafts.ts). */
export const kitKey = () => unlocked?.key ?? null;

/** Whose kit this iPad holds, if any. An expired kit is removed here (its forms waiting to send are kept). */
export async function meta(): Promise<Meta | null> {
  if (typeof indexedDB === 'undefined') return null;
  try {
    const m = await get<Meta>('meta', 'meta');
    if (!m) return null;
    if (m.kit && Date.parse(m.kit.expiresAt) < Date.now()) { await dropKit(); return (await get<Meta>('meta', 'meta')) ?? null; }
    return m;
  } catch { return null; }
}

/** The PIN, checked. Too many wrong ones remove the kit (never the forms waiting to send). */
export async function unlock(pin: string): Promise<{ ok: true } | { ok: false; left: number; wiped: boolean; waitUntil?: string }> {
  const m = await meta();
  if (!m) return { ok: false, left: 0, wiped: true };
  if (m.waitUntil && Date.parse(m.waitUntil) > Date.now()) return { ok: false, left: 0, wiped: true, waitUntil: m.waitUntil };
  const key = await derive(pin, m.salt);
  try {
    if (new TextDecoder().decode(await open_(key, m.check)) !== CHECK) throw new Error('bad');
  } catch {
    const tries = m.tries + 1;
    if (tries >= MAX_TRIES) {
      // The kit goes. Forms waiting to send stay (they are signed checks), and each further try waits WAIT_MIN.
      if (m.kit) await dropKit();
      const after = await get<Meta>('meta', 'meta');
      if (after) await put('meta', { ...after, tries, waitUntil: new Date(Date.now() + WAIT_MIN * 60_000).toISOString() }, 'meta');
      changed();
      return { ok: false, left: 0, wiped: true };
    }
    await put('meta', { ...m, tries }, 'meta');
    return { ok: false, left: MAX_TRIES - tries, wiped: false };
  }
  if (m.tries) await put('meta', { ...m, tries: 0, waitUntil: undefined }, 'meta');
  unlocked = { userId: m.userId, key };
  changed();
  return { ok: true };
}

export async function readKit(): Promise<Kit | null> {
  if (!unlocked) return null;
  const s = await get<Sealed>('sealed', 'kit');
  return s ? openJson<Kit>(unlocked.key, s) : null;
}
/** A form's blank PDF. */
export async function pdfData(templateId: number, version: number): Promise<ArrayBuffer | null> {
  if (!unlocked) return null;
  const s = await get<Sealed>('sealed', `pdf:${templateId}@${version}`);
  return s ? open_(unlocked.key, s) : null;
}

/** Saves a kit. A new PIN is set when this iPad holds nothing for this person; otherwise `pin` must be theirs. */
export async function saveKit(kit: Kit, pdfs: { templateId: number; version: number; data: ArrayBuffer }[], pin: string): Promise<void> {
  let m = await meta();
  if (m && m.userId !== kit.me.id) {
    if ((await outboxCount()).total) throw new Error(`This iPad has check forms waiting to send for ${m.userName}. They must be sent before you can save yours.`);
    await wipeAll(); m = null;
  }
  let key: CryptoKey;
  if (m) {
    const r = await unlock(pin);
    if (!r.ok) throw new Error(r.wiped ? 'Too many wrong PINs: the saved forms were removed from this iPad.' : `That is not your offline PIN (${r.left} tries left).`);
    key = unlocked!.key;
  } else {
    if (!PIN_RE.test(pin)) throw new Error('Choose a PIN of at least 6 digits.');
    const salt = crypto.getRandomValues(new Uint8Array(16));
    key = await derive(pin, salt);
    m = { userId: kit.me.id, userName: kit.me.name, salt, check: await seal(key, new TextEncoder().encode(CHECK)), tries: 0 };
  }
  // Sealed first, then saved together, so a full iPad never leaves half a kit.
  const sealedKit = await sealJson(key, kit);
  const sealedPdfs = await Promise.all(pdfs.map(async (p) => [`pdf:${p.templateId}@${p.version}`, await seal(key, p.data)] as const));
  const expiresAt = new Date(Date.parse(kit.issuedAt) + KIT_DAYS * 86_400_000).toISOString();
  const next: Meta = { ...m, kit: { issuedAt: kit.issuedAt, expiresAt, forms: kit.templates.length, pilots: kit.pilots.length } };
  await tx(['meta', 'sealed'], 'readwrite', (t) => {
    const s = t.objectStore('sealed');
    s.clear();
    s.put(sealedKit, 'kit');
    for (const [k, v] of sealedPdfs) s.put(v, k);
    t.objectStore('meta').put(next, 'meta');
  });
  unlocked = { userId: kit.me.id, key };
  changed();
}

/** Removes the kit. The forms waiting to send stay, with what unlocks them. */
export async function dropKit() {
  await tx(['meta', 'sealed', 'outbox'], 'readwrite', (t) => {
    t.objectStore('sealed').clear();
    const ms = t.objectStore('meta');
    const r = ms.get('meta');
    r.onsuccess = () => {
      if (!r.result) return;
      const c = t.objectStore('outbox').count();
      c.onsuccess = () => { if (c.result) ms.put({ ...r.result, kit: undefined }, 'meta'); else ms.delete('meta'); };
    };
  }).catch(() => {});
  await clearDrafts('offline'); // forms half filled in from the kit go with it
  changed();
}
async function wipeAll() {
  await tx(['meta', 'sealed', 'outbox'], 'readwrite', (t) => { t.objectStore('meta').clear(); t.objectStore('sealed').clear(); t.objectStore('outbox').clear(); });
  await clearDrafts('offline');
  unlocked = null;
}

// ---------- The outbox ----------
export async function addToOutbox(e: OutboxEntry): Promise<void> {
  if (!unlocked) throw new Error('Unlock the offline forms with your PIN first.');
  const row: OutboxRow = { clientId: e.body.clientId, userId: unlocked.userId, savedAt: new Date().toISOString(), sealed: await sealJson(unlocked.key, e) };
  await put('outbox', row);
  changed();
}
export async function updateOutbox(e: OutboxEntry) {
  if (!unlocked) return;
  const row = await get<OutboxRow>('outbox', e.body.clientId);
  if (row) await put('outbox', { ...row, sealed: await sealJson(unlocked.key, e) });
  changed();
}
export async function removeFromOutbox(clientId: string) {
  await del('outbox', clientId);
  const m = await get<Meta>('meta', 'meta');
  if (m && !m.kit && !(await outboxCount()).total) await del('meta', 'meta');
  changed();
}
/** How many forms wait to send, and for whom: readable without the PIN. */
export async function outboxCount(userId?: number): Promise<{ total: number; mine: number }> {
  if (typeof indexedDB === 'undefined') return { total: 0, mine: 0 };
  try {
    const rows = await tx<OutboxRow[]>(['outbox'], 'readonly', (t) => t.objectStore('outbox').getAll());
    return { total: rows.length, mine: rows.filter((r) => r.userId === userId).length };
  } catch { return { total: 0, mine: 0 }; }
}
export async function readOutbox(): Promise<(OutboxEntry & { savedAt: string })[]> {
  if (!unlocked) return [];
  const rows = await tx<OutboxRow[]>(['outbox'], 'readonly', (t) => t.objectStore('outbox').getAll());
  const mine = rows.filter((r) => r.userId === unlocked!.userId).sort((a, b) => a.savedAt.localeCompare(b.savedAt));
  return Promise.all(mine.map(async (r) => ({ ...(await openJson<OutboxEntry>(unlocked!.key, r.sealed)), savedAt: r.savedAt })));
}
