// Every document store implements this. The rest of the app never talks to the disk or to SharePoint directly.
export interface PutInput {
  folder: string[];      // e.g. ['Smith_Jordan', '07 Medical']
  filename: string;      // already made safe
  data: Buffer;          // bytes to store (already encrypted when the store asks for app-side encryption)
  mime: string;
}
export interface PutResult { ref: string; remotePath?: string; url?: string }

export interface StoreCheck { ok: boolean; detail: string }

export interface DocumentStore {
  readonly kind: 'local' | 'sharepoint';
  /** true if this app encrypts the bytes before handing them to the store */
  readonly appEncrypts: boolean;
  put(input: PutInput): Promise<PutResult>;
  get(ref: string): Promise<Buffer>;
  /** Moves a pilot's whole folder into the archive area (offboarding). Returns how stored refs change,
   *  or null when refs stay valid (SharePoint item ids survive a move). */
  archiveFolder(folder: string): Promise<((ref: string) => string) | null>;
  /** Writes new content over an existing item (SharePoint keeps the old one as a previous version). */
  replace(ref: string, data: Buffer): Promise<PutResult>;
  /** Everything currently in the store under the binder root, keyed by ref. */
  list(): Promise<Map<string, RemoteItem>>;
  check(): Promise<StoreCheck>;
  /** Permanent delete after the keeping period only (lib/removal.ts): removes one stored file. Gone already is fine. */
  removeItem(ref: string): Promise<void>;
  /** Permanent delete only: removes a pilot's folder (in place or under _Offboarded). The caller first checks that
   *  no file is left in it, so nothing dropped in by hand is lost. Gone already is fine. */
  removePath(segments: string[]): Promise<void>;
}
export interface RemoteItem { ref: string; size: number; path: string }

/** SharePoint and Windows both reject these characters in names; keep names readable but safe everywhere. */
export function safeName(name: string, fallback = 'document'): string {
  const cleaned = name
    .normalize('NFKC')
    .replace(/[\u0000-\u001f"*:<>?/\\|#%~&{}]/g, '_')
    .replace(/\s+/g, ' ')
    .replace(/^[\s.]+|[\s.]+$/g, '')
    .slice(-100);
  return cleaned || fallback;
}
