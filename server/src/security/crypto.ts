import crypto from 'node:crypto';

// AES-256-GCM. Every encryption uses a fresh 12-byte IV; the 16-byte tag authenticates the data,
// so a changed byte on disk is detected at decryption instead of returning silent garbage.
const ALG = 'aes-256-gcm';
const MAGIC = Buffer.from('PBE1');

export function encryptBuffer(key: Buffer, plain: Buffer): Buffer {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv(ALG, key, iv);
  const body = Buffer.concat([c.update(plain), c.final()]);
  return Buffer.concat([MAGIC, iv, c.getAuthTag(), body]);
}

export function decryptBuffer(key: Buffer, blob: Buffer): Buffer {
  if (blob.length < 32 || !blob.subarray(0, 4).equals(MAGIC)) throw new Error('Not an encrypted Pilot Binder file');
  const iv = blob.subarray(4, 16), tag = blob.subarray(16, 32), body = blob.subarray(32);
  const d = crypto.createDecipheriv(ALG, key, iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(body), d.final()]);
}

export const encryptText = (key: Buffer, text: string) => encryptBuffer(key, Buffer.from(text, 'utf8')).toString('base64');
export const decryptText = (key: Buffer, b64: string) => decryptBuffer(key, Buffer.from(b64, 'base64')).toString('utf8');

export const encryptJson = (key: Buffer, v: unknown) => encryptText(key, JSON.stringify(v));
export const decryptJson = <T>(key: Buffer, b64: string | null | undefined, fallback: T): T =>
  b64 ? (JSON.parse(decryptText(key, b64)) as T) : fallback;

export const sha256 = (data: Buffer | string) => crypto.createHash('sha256').update(data).digest('hex');
/** A short label for a master key (to write on its stored copies and compare), from which the key can't be worked out. */
export const keyFingerprint = (key: Buffer) => (crypto.createHmac('sha256', 'pilot-binder key fingerprint v1').update(key).digest('hex').slice(0, 16).toUpperCase().match(/.{4}/g)!.join('-'));
export const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');
