// Pure geometry for the document scanner: finding the page in a photo and straightening it.
// No browser APIs here, so it is unit-tested in Node (pilot/test/geometry.test.ts).

export interface Pt { x: number; y: number }
/** Corners in order: top-left, top-right, bottom-right, bottom-left. */
export type Quad = [Pt, Pt, Pt, Pt];

/** A default crop slightly inside the photo, used when no page edge is found. */
export const insetQuad = (w: number, h: number, f = 0.06): Quad => [
  { x: w * f, y: h * f }, { x: w * (1 - f), y: h * f }, { x: w * (1 - f), y: h * (1 - f) }, { x: w * f, y: h * (1 - f) },
];

const polyArea = (q: Pt[]) => Math.abs(q.reduce((s, p, i) => { const n = q[(i + 1) % q.length]; return s + p.x * n.y - n.x * p.y; }, 0)) / 2;

/** Otsu's threshold on 8-bit luminance values. */
export function otsu(lum: Uint8Array): number {
  const hist = new Array<number>(256).fill(0);
  for (const v of lum) hist[v]++;
  const total = lum.length;
  let sum = 0;
  for (let i = 0; i < 256; i++) sum += i * hist[i];
  let sumB = 0, wB = 0, best = 0, thr = 127;
  for (let t = 0; t < 256; t++) {
    wB += hist[t]; if (!wB) continue;
    const wF = total - wB; if (!wF) break;
    sumB += t * hist[t];
    const mB = sumB / wB, mF = (sum - sumB) / wF;
    const between = wB * wF * (mB - mF) ** 2;
    if (between > best) { best = between; thr = t; }
  }
  return thr;
}

/**
 * Finds a page (a bright, roughly four-sided shape on a darker background) in a small RGBA image.
 * Returns its corners in that image's pixels, or null if nothing convincing was found.
 * Method: Otsu threshold -> largest bright 4-connected region -> its extreme points along the diagonals.
 */
export function detectPage(rgba: Uint8ClampedArray | Uint8Array, w: number, h: number): Quad | null {
  const n = w * h;
  const lum = new Uint8Array(n);
  for (let i = 0; i < n; i++) lum[i] = (rgba[i * 4] * 299 + rgba[i * 4 + 1] * 587 + rgba[i * 4 + 2] * 114) / 1000;
  const thr = otsu(lum);
  const bright = new Uint8Array(n);
  for (let i = 0; i < n; i++) bright[i] = lum[i] > thr ? 1 : 0;

  // Largest connected bright region (iterative flood fill).
  const label = new Int32Array(n);
  const stack = new Int32Array(n);
  let bestLabel = 0, bestSize = 0, next = 0;
  for (let s = 0; s < n; s++) {
    if (!bright[s] || label[s]) continue;
    next++;
    let top = 0, size = 0;
    stack[top++] = s; label[s] = next;
    while (top) {
      const p = stack[--top]; size++;
      const x = p % w, y = (p - x) / w;
      if (x > 0 && bright[p - 1] && !label[p - 1]) { label[p - 1] = next; stack[top++] = p - 1; }
      if (x < w - 1 && bright[p + 1] && !label[p + 1]) { label[p + 1] = next; stack[top++] = p + 1; }
      if (y > 0 && bright[p - w] && !label[p - w]) { label[p - w] = next; stack[top++] = p - w; }
      if (y < h - 1 && bright[p + w] && !label[p + w]) { label[p + w] = next; stack[top++] = p + w; }
    }
    if (size > bestSize) { bestSize = size; bestLabel = next; }
  }
  if (bestSize < n * 0.12 || bestSize > n * 0.97) return null;

  // Extreme points: top-left minimises x+y, bottom-right maximises it; top-right maximises x-y, bottom-left minimises it.
  let tl = { x: 0, y: 0, v: Infinity }, br = { x: 0, y: 0, v: -Infinity }, tr = { x: 0, y: 0, v: -Infinity }, bl = { x: 0, y: 0, v: Infinity };
  for (let p = 0; p < n; p++) {
    if (label[p] !== bestLabel) continue;
    const x = p % w, y = (p - x) / w;
    const s = x + y, d = x - y;
    if (s < tl.v) tl = { x, y, v: s };
    if (s > br.v) br = { x, y, v: s };
    if (d > tr.v) tr = { x, y, v: d };
    if (d < bl.v) bl = { x, y, v: d };
  }
  const q: Quad = [{ x: tl.x, y: tl.y }, { x: tr.x + 1, y: tr.y }, { x: br.x + 1, y: br.y + 1 }, { x: bl.x, y: bl.y + 1 }];
  // The four points must enclose most of the region, or the shape was not a page (e.g. a blob of light).
  if (polyArea(q) < bestSize * 0.8 || polyArea(q) < n * 0.1) return null;
  return q;
}

/** Output size for a straightened page: the longer of each pair of opposite edges, capped. */
export function outputSize(q: Quad, maxSide = 2200): { w: number; h: number } {
  const d = (a: Pt, b: Pt) => Math.hypot(a.x - b.x, a.y - b.y);
  let w = Math.max(d(q[0], q[1]), d(q[3], q[2]));
  let h = Math.max(d(q[0], q[3]), d(q[1], q[2]));
  const k = Math.min(1, maxSide / Math.max(w, h));
  w = Math.max(1, Math.round(w * k)); h = Math.max(1, Math.round(h * k));
  return { w, h };
}

/**
 * The 3x3 projective transform (row-major, h33 = 1) that maps the output rectangle (0,0)-(w,h) onto the
 * quad in the source photo. Solved directly as an 8x8 linear system.
 */
export function homography(w: number, h: number, q: Quad): number[] {
  const src: Pt[] = [{ x: 0, y: 0 }, { x: w, y: 0 }, { x: w, y: h }, { x: 0, y: h }];
  const A: number[][] = [];
  for (let i = 0; i < 4; i++) {
    const { x, y } = src[i], { x: u, y: v } = q[i];
    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y, u]);
    A.push([0, 0, 0, x, y, 1, -v * x, -v * y, v]);
  }
  // Gaussian elimination with partial pivoting.
  for (let c = 0; c < 8; c++) {
    let piv = c;
    for (let r = c + 1; r < 8; r++) if (Math.abs(A[r][c]) > Math.abs(A[piv][c])) piv = r;
    [A[c], A[piv]] = [A[piv], A[c]];
    if (Math.abs(A[c][c]) < 1e-12) throw new Error('The corners do not make a page shape.');
    for (let r = 0; r < 8; r++) {
      if (r === c) continue;
      const f = A[r][c] / A[c][c];
      for (let k = c; k < 9; k++) A[r][k] -= f * A[c][k];
    }
  }
  const hm = A.map((row, i) => row[8] / row[i]);
  return [...hm, 1];
}

export const applyH = (H: number[], x: number, y: number): Pt => {
  const z = H[6] * x + H[7] * y + H[8];
  return { x: (H[0] * x + H[1] * y + H[2]) / z, y: (H[3] * x + H[4] * y + H[5]) / z };
};

/** Straightens the quad from a source RGBA image into a new w x h RGBA image (bilinear sampling). */
export function warp(src: Uint8ClampedArray, sw: number, sh: number, q: Quad, w: number, h: number): Uint8ClampedArray {
  const H = homography(w, h, q);
  const out = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const z = H[6] * (x + 0.5) + H[7] * (y + 0.5) + H[8];
      let u = (H[0] * (x + 0.5) + H[1] * (y + 0.5) + H[2]) / z - 0.5;
      let v = (H[3] * (x + 0.5) + H[4] * (y + 0.5) + H[5]) / z - 0.5;
      u = Math.min(Math.max(u, 0), sw - 1); v = Math.min(Math.max(v, 0), sh - 1);
      const x0 = u | 0, y0 = v | 0, x1 = Math.min(x0 + 1, sw - 1), y1 = Math.min(y0 + 1, sh - 1);
      const fx = u - x0, fy = v - y0;
      const i00 = (y0 * sw + x0) * 4, i10 = (y0 * sw + x1) * 4, i01 = (y1 * sw + x0) * 4, i11 = (y1 * sw + x1) * 4;
      const o = (y * w + x) * 4;
      for (let c = 0; c < 3; c++) {
        const top = src[i00 + c] + (src[i10 + c] - src[i00 + c]) * fx;
        const bot = src[i01 + c] + (src[i11 + c] - src[i01 + c]) * fx;
        out[o + c] = top + (bot - top) * fy;
      }
      out[o + 3] = 255;
    }
  }
  return out;
}

/**
 * "Clean document" look: greyscale, then stretch so the paper is white and the ink is dark
 * (levels from the 2nd and 92nd percentiles), which also removes most shadows' greyness.
 */
export function enhance(px: Uint8ClampedArray): Uint8ClampedArray {
  const n = px.length / 4;
  const g = new Uint8Array(n);
  const hist = new Array<number>(256).fill(0);
  for (let i = 0; i < n; i++) { const v = (px[i * 4] * 299 + px[i * 4 + 1] * 587 + px[i * 4 + 2] * 114) / 1000; g[i] = v; hist[g[i]]++; }
  const pct = (p: number) => { let acc = 0; for (let i = 0; i < 256; i++) { acc += hist[i]; if (acc >= n * p) return i; } return 255; };
  const lo = pct(0.02), hi = Math.max(pct(0.92), lo + 20);
  const out = new Uint8ClampedArray(px.length);
  for (let i = 0; i < n; i++) {
    const v = Math.max(0, Math.min(255, ((g[i] - lo) * 255) / (hi - lo)));
    out[i * 4] = out[i * 4 + 1] = out[i * 4 + 2] = v; out[i * 4 + 3] = 255;
  }
  return out;
}

/** Rotates corners when the photo itself is turned 90° clockwise (w,h are the size before turning). */
export const rotateQuadCW = (q: Quad, h: number): Quad => {
  const r = q.map((p) => ({ x: h - p.y, y: p.x }));
  return [r[3], r[0], r[1], r[2]];
};
