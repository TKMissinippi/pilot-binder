// Makes a self-signed X.509 certificate with Node's own crypto (no OpenSSL on the server, no extra package).
// Used by the setup wizard for two things:
//   - the temporary HTTPS certificate the server starts with, until IT installs the company's own; and
//   - the certificate credentials of the two Microsoft Entra app registrations (the public half is uploaded to
//     Entra, the private key never leaves this server), so the app needs no client secret.
import crypto from 'node:crypto';
import net from 'node:net';

// --- A minimal DER encoder: just the types a certificate needs. ---
function len(n: number): Buffer {
  if (n < 0x80) return Buffer.from([n]);
  const bytes: number[] = [];
  for (let v = n; v > 0; v = Math.floor(v / 256)) bytes.unshift(v & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
const tlv = (tag: number, body: Buffer) => Buffer.concat([Buffer.from([tag]), len(body.length), body]);
const seq = (...items: Buffer[]) => tlv(0x30, Buffer.concat(items));
const set = (...items: Buffer[]) => tlv(0x31, Buffer.concat(items));
const ctx = (n: number, body: Buffer, constructed = true) => tlv((constructed ? 0xa0 : 0x80) | n, body);
const nul = () => Buffer.from([0x05, 0x00]);
const bool = (v: boolean) => tlv(0x01, Buffer.from([v ? 0xff : 0x00]));
const octets = (b: Buffer) => tlv(0x04, b);
const bits = (b: Buffer, unused = 0) => tlv(0x03, Buffer.concat([Buffer.from([unused]), b]));
const utf8 = (s: string) => tlv(0x0c, Buffer.from(s, 'utf8'));
function integer(b: Buffer): Buffer {
  let i = 0;
  while (i < b.length - 1 && b[i] === 0) i++;
  let v = b.subarray(i);
  if (v[0] & 0x80) v = Buffer.concat([Buffer.from([0]), v]);
  return tlv(0x02, v);
}
function oid(dotted: string): Buffer {
  const p = dotted.split('.').map(Number);
  const out = [40 * p[0] + p[1]];
  for (const n of p.slice(2)) {
    const enc: number[] = [n & 0x7f];
    for (let v = Math.floor(n / 128); v > 0; v = Math.floor(v / 128)) enc.unshift(0x80 | (v & 0x7f));
    out.push(...enc);
  }
  return tlv(0x06, Buffer.from(out));
}
function time(d: Date): Buffer {
  const iso = d.toISOString().replace(/[-:T]/g, '').slice(0, 14) + 'Z'; // YYYYMMDDHHMMSSZ
  return d.getUTCFullYear() < 2050 ? tlv(0x17, Buffer.from(iso.slice(2))) : tlv(0x18, Buffer.from(iso));
}
const name = (cn: string, org?: string) => seq(
  ...(org ? [set(seq(oid('2.5.4.10'), utf8(org)))] : []),
  set(seq(oid('2.5.4.3'), utf8(cn))),
);
const ext = (id: string, critical: boolean, value: Buffer) => seq(oid(id), ...(critical ? [bool(true)] : []), octets(value));

function ipBytes(ip: string): Buffer {
  if (net.isIPv4(ip)) return Buffer.from(ip.split('.').map(Number));
  // IPv6: expand "::" then 8 groups of 16 bits.
  const [head, tail] = ip.split('::');
  const h = head ? head.split(':') : [];
  const t = tail !== undefined && tail !== '' ? tail.split(':') : [];
  const groups = tail === undefined ? h : [...h, ...Array(8 - h.length - t.length).fill('0'), ...t];
  return Buffer.from(groups.flatMap((g) => { const n = parseInt(g, 16); return [n >> 8, n & 0xff]; }));
}

export interface SelfSigned {
  certPem: string;
  keyPem: string;
  /** SHA-1 of the DER certificate, upper-case hex: what Entra shows as the thumbprint. */
  thumbprint: string;
  /** The DER certificate, base64: the "key" value Entra's keyCredentials expects. */
  derBase64: string;
  notAfter: Date;
}

/**
 * A self-signed certificate. `names` are host names and IP addresses for HTTPS (subject alternative names); an
 * Entra credential certificate needs none. RSA 2048 + SHA-256, accepted by browsers and by Entra.
 */
export function selfSignedCertificate(o: { commonName: string; organisation?: string; names?: string[]; days: number; now?: Date }): SelfSigned {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const now = o.now ?? new Date();
  const notBefore = new Date(now.getTime() - 5 * 60_000); // a little slack for clocks that are slightly off
  const notAfter = new Date(now.getTime() + o.days * 86_400_000);
  const sha256Rsa = seq(oid('1.2.840.113549.1.1.11'), nul());
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const ski = crypto.createHash('sha1').update(spki).digest();
  const sans = (o.names ?? []).filter(Boolean).map((n) => (net.isIP(n) ? ctx(7, ipBytes(n), false) : ctx(2, Buffer.from(n.toLowerCase(), 'ascii'), false)));
  const serial = crypto.randomBytes(16); serial[0] &= 0x7f; serial[0] |= 0x01;
  const extensions = [
    ext('2.5.29.19', true, seq()),                                           // basicConstraints: not a CA
    ext('2.5.29.15', true, bits(Buffer.from([0xa0]), 5)),                    // keyUsage: digitalSignature, keyEncipherment
    ext('2.5.29.37', false, seq(oid('1.3.6.1.5.5.7.3.1'), oid('1.3.6.1.5.5.7.3.2'))), // serverAuth, clientAuth
    ext('2.5.29.14', false, octets(ski)),                                    // subjectKeyIdentifier
    ...(sans.length ? [ext('2.5.29.17', false, seq(...sans))] : []),
  ];
  const subject = name(o.commonName, o.organisation);
  const tbs = seq(
    ctx(0, integer(Buffer.from([2]))),
    integer(serial),
    sha256Rsa,
    subject,
    seq(time(notBefore), time(notAfter)),
    subject,
    spki,
    ctx(3, seq(...extensions)),
  );
  const signature = crypto.sign('sha256', tbs, privateKey);
  const der = seq(tbs, sha256Rsa, bits(signature));
  const b64 = der.toString('base64');
  return {
    certPem: `-----BEGIN CERTIFICATE-----\n${b64.match(/.{1,64}/g)!.join('\n')}\n-----END CERTIFICATE-----\n`,
    keyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
    thumbprint: crypto.createHash('sha1').update(der).digest('hex').toUpperCase(),
    derBase64: b64,
    notAfter,
  };
}

/** Facts about a PEM certificate for the wizard and the health page. */
export function describeCertificate(certPem: string | Buffer) {
  const c = new crypto.X509Certificate(certPem);
  const names = (c.subjectAltName ?? '').split(/,\s*/).map((s) => s.replace(/^(DNS|IP Address):/, '').trim()).filter(Boolean);
  return {
    subject: c.subject.replace(/\n/g, ', '),
    issuer: c.issuer.replace(/\n/g, ', '),
    selfSigned: c.subject === c.issuer && c.verify(c.publicKey),
    names,
    validFrom: new Date(c.validFrom).toISOString(),
    validTo: new Date(c.validTo).toISOString(),
    thumbprint: c.fingerprint.replace(/:/g, ''),
    x509: c,
  };
}

/** Whether a certificate name list covers a host (exact, or a one-level wildcard such as *.example.ca). */
export function certCoversHost(names: string[], host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '');
  return names.some((n) => {
    const v = n.toLowerCase();
    if (v === h) return true;
    if (v.startsWith('*.')) { const rest = h.split('.').slice(1).join('.'); return rest === v.slice(2) && h.split('.').length > 2; }
    return false;
  });
}
