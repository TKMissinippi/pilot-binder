// Pure geometry for the document scanner: finding the page in a photo and straightening it.
// No browser APIs here, so it is unit-tested in Node (pilot/test/geometry.test.ts).

export interface Pt { x: number; y: number }
/** Corners in order: top-left, top-right, bottom-right, bottom-left. */
export type Quad = [Pt, Pt, Pt, Pt];

/** A default crop slightly inside the photo, used when no page edge is found. */
export const insetQuad = (w: number, h: number, f = 0.06): Quad => [
  { x: w * f, y: h * f }, { x: w * (1 - f), y: h * f }, { x: w * (1 - f), y: h * (1 - f) }, { x: w * f, y: h * (1 - f) },
];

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
 * The scanned look, as scanner apps do it: the paper's own brightness is measured across the page (it is rarely even:
 * a shadow from the phone, a lamp to one side) and divided out, so the paper comes out white everywhere and the ink
 * keeps its contrast.
 *  - 'document': greyscale, paper white, ink near black, mid-greys pushed darker so text is crisp.
 *  - 'colour': the same white paper, colours kept (stamps, signatures in blue, photos).
 * The first version stretched the levels of the whole page at once. Any shadow, a photo on the card, or a bit of
 * table inside the crop then set the levels for everything, and the page came out grey and washed out.
 */
export function enhance(px: Uint8ClampedArray, w: number, h: number, look: 'document' | 'colour' = 'document'): Uint8ClampedArray {
  const n = w * h;
  const L = new Float32Array(n);
  for (let i = 0; i < n; i++) L[i] = (px[i * 4] * 299 + px[i * 4 + 1] * 587 + px[i * 4 + 2] * 114) / 1000;
  const bg = paperLevel(L, w, h);
  // Ratio to the paper: 1 on paper, lower for ink.
  const ratio = new Float32Array(n);
  const hist = new Uint32Array(256);
  for (let i = 0; i < n; i++) { const r = Math.min(1.2, L[i] / Math.max(bg[i], 1)); ratio[i] = r; hist[Math.min(255, Math.round(r * 212))]++; }
  // The darkest ink (1st percentile) goes to black, but never lift a page with no real ink into black.
  let acc = 0, lo = 0;
  for (let i = 0; i < 256; i++) { acc += hist[i]; if (acc >= n * 0.01) { lo = i / 212; break; } }
  // Colour keeps its ink as it is (relative to the paper), so a blue signature is not pushed to black.
  lo = look === 'colour' ? 0 : Math.min(lo, 0.45);
  const white = 0.86; // within 14% of the paper's brightness: paper
  const out = new Uint8ClampedArray(px.length);
  for (let i = 0; i < n; i++) {
    const t = Math.max(0, Math.min(1, (ratio[i] - lo) / (white - lo)));
    const o = i * 4;
    if (look === 'document') {
      const v = 255 * Math.pow(t, 1.6);
      out[o] = out[o + 1] = out[o + 2] = v;
    } else {
      // Each colour scaled by the same factor as its brightness, so hues stay and the paper turns white.
      const k = (255 * Math.pow(t, 1.25)) / Math.max(L[i], 1);
      out[o] = px[o] * k; out[o + 1] = px[o + 1] * k; out[o + 2] = px[o + 2] * k;
    }
    out[o + 3] = 255;
  }
  return out;
}

/**
 * The paper's brightness at each pixel: the bright end of each small block (ink is dark, paper is bright), spread
 * over neighbouring blocks so a block that is all ink or photo borrows from the paper around it, then smoothed.
 */
export function paperLevel(L: Float32Array, w: number, h: number): Float32Array {
  const B = Math.max(8, Math.round(Math.max(w, h) / 40));
  const gw = Math.ceil(w / B), gh = Math.ceil(h / B);
  let grid = new Float32Array(gw * gh);
  const hist = new Uint32Array(256);
  for (let by = 0; by < gh; by++) for (let bx = 0; bx < gw; bx++) {
    hist.fill(0);
    let cnt = 0;
    const x1 = Math.min(w, (bx + 1) * B), y1 = Math.min(h, (by + 1) * B);
    for (let y = by * B; y < y1; y += 2) for (let x = bx * B; x < x1; x += 2) { hist[L[y * w + x] | 0]++; cnt++; }
    let acc = 0, v = 255;
    for (let i = 255; i >= 0; i--) { acc += hist[i]; if (acc >= cnt * 0.1) { v = i; break; } } // 90th percentile
    grid[by * gw + bx] = v;
  }
  // Spread the bright values (a 5x5 maximum), then smooth twice (a 3x3 mean): dark blocks take the paper around them.
  const pass = (f: (vals: number[]) => number, r: number) => {
    const g2 = new Float32Array(gw * gh);
    for (let y = 0; y < gh; y++) for (let x = 0; x < gw; x++) {
      const vals: number[] = [];
      for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) {
        const xx = x + dx, yy = y + dy;
        if (xx >= 0 && yy >= 0 && xx < gw && yy < gh) vals.push(grid[yy * gw + xx]);
      }
      g2[y * gw + x] = f(vals);
    }
    grid = g2;
  };
  pass((v) => Math.max(...v), 2);
  pass((v) => v.reduce((a, b) => a + b, 0) / v.length, 1);
  pass((v) => v.reduce((a, b) => a + b, 0) / v.length, 1);
  // Bilinear from block centres to every pixel.
  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const gy = Math.min(gh - 1, Math.max(0, (y + 0.5) / B - 0.5)), y0 = Math.floor(gy), y1 = Math.min(gh - 1, y0 + 1), fy = gy - y0;
    for (let x = 0; x < w; x++) {
      const gx = Math.min(gw - 1, Math.max(0, (x + 0.5) / B - 0.5)), x0 = Math.floor(gx), x1 = Math.min(gw - 1, x0 + 1), fx = gx - x0;
      const top = grid[y0 * gw + x0] * (1 - fx) + grid[y0 * gw + x1] * fx;
      const bot = grid[y1 * gw + x0] * (1 - fx) + grid[y1 * gw + x1] * fx;
      out[y * w + x] = top * (1 - fy) + bot * fy;
    }
  }
  return out;
}

/** Rotates corners when the photo itself is turned 90° clockwise (w,h are the size before turning). */
export const rotateQuadCW = (q: Quad, h: number): Quad => {
  const r = q.map((p) => ({ x: h - p.y, y: p.x }));
  return [r[3], r[0], r[1], r[2]];
};
