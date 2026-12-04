import crypto from 'node:crypto';

// RFC 6238 time-based one-time codes (6 digits, 30 s, SHA-1), the format every authenticator app reads.
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(buf: Buffer): string {
  let bits = 0, value = 0, out = '';
  for (const byte of buf) {
    value = (value << 8) | byte; bits += 8;
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(s: string): Buffer {
  const clean = s.replace(/=+$/, '').replace(/\s/g, '').toUpperCase();
  let bits = 0, value = 0; const out: number[] = [];
  for (const ch of clean) {
    const i = B32.indexOf(ch);
    if (i < 0) throw new Error('Invalid base32');
    value = (value << 5) | i; bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
}

export const newTotpSecret = () => base32Encode(crypto.randomBytes(20));

export function totpAt(secret: string, timeMs: number, step = 30): string {
  const counter = Math.floor(timeMs / 1000 / step);
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac('sha1', base32Decode(secret)).update(msg).digest();
  const off = h[h.length - 1] & 0xf;
  const code = ((h.readUInt32BE(off) & 0x7fffffff) % 1_000_000).toString();
  return code.padStart(6, '0');
}

// Accepts the current code and one step either side for clock drift. Constant-time compare.
// Returns the matching 30-second step number, or null.
export function matchTotp(secret: string, code: string, timeMs = Date.now(), step = 30): number | null {
  if (!/^\d{6}$/.test(code)) return null;
  const now = Math.floor(timeMs / 1000 / step);
  let found: number | null = null;
  for (const d of [-1, 0, 1]) {
    const expected = Buffer.from(totpAt(secret, (now + d) * step * 1000, step));
    if (crypto.timingSafeEqual(expected, Buffer.from(code)) && found === null) found = now + d;
  }
  return found;
}

export const verifyTotp = (secret: string, code: string, timeMs = Date.now()) => matchTotp(secret, code, timeMs) !== null;

export const totpUri = (secret: string, account: string, issuer = 'Pilot Binder') =>
  `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(account)}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
