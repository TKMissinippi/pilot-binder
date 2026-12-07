// Small greyscale image helpers for back-scanning: shrink a scanned page and write it as a PNG (page thumbnails).
import zlib from 'node:zlib';

/** A greyscale image shrunk (box average) to fit within maxW x maxH. Never enlarged. */
export function shrink(gray: Uint8Array, w: number, h: number, maxW: number, maxH = Infinity): { gray: Buffer; w: number; h: number } {
  const f = Math.max(1, w / maxW, h / maxH);
  if (f === 1) return { gray: Buffer.from(gray), w, h };
  const W = Math.max(1, Math.round(w / f)), H = Math.max(1, Math.round(h / f));
  const out = Buffer.alloc(W * H);
  for (let y = 0; y < H; y++) {
    const y0 = Math.floor(y * f), y1 = Math.min(h, Math.max(y0 + 1, Math.floor((y + 1) * f)));
    for (let x = 0; x < W; x++) {
      const x0 = Math.floor(x * f), x1 = Math.min(w, Math.max(x0 + 1, Math.floor((x + 1) * f)));
      let sum = 0;
      for (let yy = y0; yy < y1; yy++) for (let xx = x0; xx < x1; xx++) sum += gray[yy * w + xx];
      out[y * W + x] = Math.round(sum / ((y1 - y0) * (x1 - x0)));
    }
  }
  return { gray: out, w: W, h: H };
}

/** The share of dark pixels (below 128), 0 to 1. */
export function inkShare(gray: Uint8Array): number {
  let dark = 0;
  for (let i = 0; i < gray.length; i++) if (gray[i] < 128) dark++;
  return gray.length ? dark / gray.length : 0;
}

const CRC = new Int32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c; });
function crc32(b: Buffer) { let c = -1; for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 0xff] ^ (c >>> 8); return (c ^ -1) >>> 0; }
function chunk(type: string, data: Buffer) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}

/** An 8-bit greyscale PNG. level is how hard it is compressed (1: fastest, for a picture that is only passed on). */
export function grayPng(gray: Uint8Array, w: number, h: number, level = 9): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 0; // 8 bits, greyscale
  const raw = Buffer.alloc((w + 1) * h);
  for (let y = 0; y < h; y++) { raw[y * (w + 1)] = 0; Buffer.from(gray.buffer, gray.byteOffset + y * w, w).copy(raw, y * (w + 1) + 1); }
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level })), chunk('IEND', Buffer.alloc(0))]);
}
