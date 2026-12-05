// Finding the document in a photo, the way scanner apps do: from the edges, not only from brightness.
// No browser APIs here, so it is unit-tested in Node (pilot/test/detect.test.ts).
//
// The first version looked for "the biggest bright patch on a darker table". That fails exactly where pilots scan:
// a white card or certificate on a white or light desk, a page under uneven light, or a card with a photo on it.
// Then it fell back to the whole photo, uncropped and unstraightened.
//
// Now:
//  1. Edges: greyscale (plus a colour-difference channel, so a white page on a beige desk still has an edge), a light
//     blur, Sobel gradients, thin edges kept.
//  2. Straight lines: a Hough transform over the edge points finds the strongest straight lines.
//  3. Page shapes: every pair of roughly horizontal lines with every pair of roughly vertical lines gives four
//     corners. Shapes that are not convex, too small, or too skewed are dropped. The bright-patch method still adds
//     its own shape as a candidate.
//  4. Each candidate is scored by how much of its outline actually lies on an edge, all four sides. The best one
//     wins if it is convincing; otherwise null (the app then uses a default crop and the pilot drags the corners).
//  5. refineQuad() then fits each side again on a larger copy of the photo, for corners accurate to a few pixels.
import { otsu, type Pt, type Quad } from './geometry';

const polyArea = (q: Pt[]) => Math.abs(q.reduce((s, p, i) => { const n = q[(i + 1) % q.length]; return s + p.x * n.y - n.x * p.y; }, 0)) / 2;

export interface Gradients { w: number; h: number; gx: Float32Array; gy: Float32Array; mag: Float32Array; lum: Float32Array }

/** Luminance plus a colour-difference channel, blurred, with Sobel gradients. */
export function gradients(rgba: Uint8ClampedArray | Uint8Array, w: number, h: number): Gradients {
  const n = w * h;
  const lum = new Float32Array(n), chroma = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const r = rgba[i * 4], g = rgba[i * 4 + 1], b = rgba[i * 4 + 2];
    lum[i] = (r * 299 + g * 587 + b * 114) / 1000;
    // A white page on a beige or wood desk differs more in colour than in brightness.
    chroma[i] = (Math.max(r, g, b) - Math.min(r, g, b)) * 1.5;
  }
  const L = blur(blur(lum, w, h), w, h), C = blur(blur(chroma, w, h), w, h);
  const gx = new Float32Array(n), gy = new Float32Array(n), mag = new Float32Array(n);
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      const sx = (a: Float32Array) => (a[i - w + 1] + 2 * a[i + 1] + a[i + w + 1]) - (a[i - w - 1] + 2 * a[i - 1] + a[i + w - 1]);
      const sy = (a: Float32Array) => (a[i + w - 1] + 2 * a[i + w] + a[i + w + 1]) - (a[i - w - 1] + 2 * a[i - w] + a[i - w + 1]);
      let ax = sx(L), ay = sy(L);
      const cx = sx(C), cy = sy(C);
      // Use whichever channel shows the stronger edge here.
      if (cx * cx + cy * cy > ax * ax + ay * ay) { ax = cx; ay = cy; }
      gx[i] = ax; gy[i] = ay; mag[i] = Math.hypot(ax, ay);
    }
  }
  return { w, h, gx, gy, mag, lum: L };
}

function blur(a: Float32Array, w: number, h: number): Float32Array {
  const t = new Float32Array(a.length), o = new Float32Array(a.length);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x;
    t[i] = (a[x > 0 ? i - 1 : i] + a[i] + a[x < w - 1 ? i + 1 : i]) / 3;
  }
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x;
    o[i] = (t[y > 0 ? i - w : i] + t[i] + t[y < h - 1 ? i + w : i]) / 3;
  }
  return o;
}

/** Thin, strong edge points: local maxima of the gradient across the edge, above a threshold set from the photo. */
function edgePoints(G: Gradients): { idx: Int32Array; count: number; thr: number } {
  const { w, h, gx, gy, mag } = G;
  // Threshold: well above the photo's background texture and noise (most of a photo has almost no gradient), but low
  // enough for the faint edge of a white page on a white desk. Printed text is far stronger; it is not what sets this.
  const sample: number[] = [];
  for (let i = 0; i < mag.length; i += 7) sample.push(mag[i]);
  sample.sort((a, b) => a - b);
  const thr = Math.min(60, Math.max(14, sample[Math.floor(sample.length * 0.6)] * 5));
  const idx = new Int32Array(w * h);
  let count = 0;
  for (let y = 2; y < h - 2; y++) {
    for (let x = 2; x < w - 2; x++) {
      const i = y * w + x, m = mag[i];
      if (m < thr) continue;
      const ax = Math.abs(gx[i]), ay = Math.abs(gy[i]);
      let a: number, b: number;
      if (ax > 2.4 * ay) { a = mag[i - 1]; b = mag[i + 1]; }
      else if (ay > 2.4 * ax) { a = mag[i - w]; b = mag[i + w]; }
      else if ((gx[i] > 0) === (gy[i] > 0)) { a = mag[i - w - 1]; b = mag[i + w + 1]; }
      else { a = mag[i - w + 1]; b = mag[i + w - 1]; }
      if (m >= a && m >= b) idx[count++] = i;
    }
  }
  return { idx, count, thr };
}

interface Line { theta: number; rho: number; votes: number } // x cos θ + y sin θ = ρ, θ in [0, π)

const NT = 180;
const COS = Float32Array.from({ length: NT }, (_, t) => Math.cos((t * Math.PI) / NT));
const SIN = Float32Array.from({ length: NT }, (_, t) => Math.sin((t * Math.PI) / NT));

/** The strongest straight lines through the edge points (each point votes only near its own edge direction). */
function houghLines(G: Gradients, e: { idx: Int32Array; count: number }, max = 28): Line[] {
  const { w, h, gx, gy } = G;
  const diag = Math.ceil(Math.hypot(w, h));
  const nr = 2 * diag + 1;
  const acc = new Float32Array(NT * nr);
  const span = 12; // degrees either side of the gradient direction
  for (let k = 0; k < e.count; k++) {
    const i = e.idx[k], x = i % w, y = (i - x) / w;
    let t0 = Math.round((Math.atan2(gy[i], gx[i]) * NT) / Math.PI);
    t0 = ((t0 % NT) + NT) % NT;
    for (let d = -span; d <= span; d++) {
      const t = (t0 + d + NT) % NT;
      const r = Math.round(x * COS[t] + y * SIN[t]) + diag;
      acc[t * nr + r] += 1 - Math.abs(d) / (span + 1);
    }
  }
  // Peaks, strongest first, with neighbouring peaks (similar angle and distance) suppressed.
  const minVotes = Math.min(w, h) * 0.12;
  const cand: number[] = [];
  for (let j = 0; j < acc.length; j++) if (acc[j] >= minVotes) cand.push(j);
  cand.sort((a, b) => acc[b] - acc[a]);
  const out: Line[] = [];
  const near = Math.max(4, Math.min(w, h) * 0.015);
  for (const j of cand) {
    const t = Math.floor(j / nr), r = (j % nr) - diag;
    const theta = (t * Math.PI) / NT;
    if (out.some((l) => angleDiff(l.theta, theta) < (7 * Math.PI) / 180 && Math.abs(signedRho(l, theta) - r) < near)) continue;
    out.push({ theta, rho: r, votes: acc[j] });
    if (out.length >= max) break;
  }
  return out;
}
/** Difference between two line angles, modulo π. */
const angleDiff = (a: number, b: number) => { const d = Math.abs(a - b) % Math.PI; return Math.min(d, Math.PI - d); };
/** The line's ρ expressed for angle θ' (flips sign when the two angles are on opposite ends of [0, π)). */
const signedRho = (l: Line, theta: number) => (Math.abs(l.theta - theta) > Math.PI / 2 ? -l.rho : l.rho);

function intersect(a: Line, b: Line): Pt | null {
  const c1 = Math.cos(a.theta), s1 = Math.sin(a.theta), c2 = Math.cos(b.theta), s2 = Math.sin(b.theta);
  const det = c1 * s2 - s1 * c2;
  if (Math.abs(det) < 1e-6) return null;
  return { x: (a.rho * s2 - b.rho * s1) / det, y: (c1 * b.rho - c2 * a.rho) / det };
}

/** Corners in order top-left, top-right, bottom-right, bottom-left, for a convex quadrilateral. */
export function orderCorners(pts: Pt[]): Quad {
  const c = { x: pts.reduce((s, p) => s + p.x, 0) / 4, y: pts.reduce((s, p) => s + p.y, 0) / 4 };
  const ring = [...pts].sort((a, b) => Math.atan2(a.y - c.y, a.x - c.x) - Math.atan2(b.y - c.y, b.x - c.x)); // clockwise on screen
  // Start at the corner nearest the top-left (smallest x + y).
  let s = 0;
  ring.forEach((p, i) => { if (p.x + p.y < ring[s].x + ring[s].y) s = i; });
  return [0, 1, 2, 3].map((k) => ring[(s + k) % 4]) as Quad;
}

function convex(q: Quad): boolean {
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const a = q[i], b = q[(i + 1) % 4], c = q[(i + 2) % 4];
    const z = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
    if (Math.abs(z) < 1e-9) return false;
    if (!sign) sign = Math.sign(z); else if (Math.sign(z) !== sign) return false;
  }
  return true;
}

/** Each corner's angle stays within 40°-140° (a page seen at an angle, not a sliver). */
function sensibleAngles(q: Quad): boolean {
  for (let i = 0; i < 4; i++) {
    const p = q[(i + 3) % 4], c = q[i], n = q[(i + 1) % 4];
    const a = Math.atan2(p.y - c.y, p.x - c.x), b = Math.atan2(n.y - c.y, n.x - c.x);
    let d = Math.abs(a - b); if (d > Math.PI) d = 2 * Math.PI - d;
    if (d < (40 * Math.PI) / 180 || d > (140 * Math.PI) / 180) return false;
  }
  return true;
}

/**
 * Share of each side of the quad that lies on an edge running the same way, with the same side brighter all the
 * way round: a page is lighter than the desk around it (or, rarely, darker), whereas the edge of a photo printed on
 * the page, or of the page's shadow on the desk, has its bright side the other way.
 */
export function sideSupport(G: Gradients, q: Quad, thr: number): { support: number[]; lighter: boolean } {
  const { w, h, gx, gy, lum } = G;
  const per = [0, 1, 2, 3].map((s) => {
    const a = q[s], b = q[(s + 1) % 4];
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    if (len < 4) return { lighter: 0, darker: 0, offPhoto: false };
    // Corners go clockwise on screen, so this normal points into the quad.
    const nx = -(b.y - a.y) / len, ny = (b.x - a.x) / len;
    let lighter = 0, darker = 0, total = 0;
    const steps = Math.floor(len);
    const at = (x: number, y: number) => lum[Math.min(h - 1, Math.max(0, Math.round(y))) * w + Math.min(w - 1, Math.max(0, Math.round(x)))];
    for (let k = 1; k < steps; k++) {
      const t = k / steps;
      const px = a.x + (b.x - a.x) * t, py = a.y + (b.y - a.y) * t;
      if (px < 2 || py < 2 || px > w - 3 || py > h - 3) continue; // off the photo: neither for nor against
      total++;
      let best = 0, bo = 0;
      for (let o = -2; o <= 2; o++) {
        const x = Math.round(px + nx * o), y = Math.round(py + ny * o);
        const along = Math.abs(gx[y * w + x] * nx + gy[y * w + x] * ny);
        if (along > best) { best = along; bo = o; }
      }
      if (best < thr * 0.6) continue;
      const ex = px + nx * bo, ey = py + ny * bo;
      const d = at(ex + nx * 2.5, ey + ny * 2.5) - at(ex - nx * 2.5, ey - ny * 2.5);
      if (d > 1.5) lighter++; else if (d < -1.5) darker++;
      else { lighter += 0.5; darker += 0.5; } // a colour edge with no brightness step: either way
    }
    // A side mostly outside the photo cannot be checked: it counts as weak, not as proof.
    const offPhoto = total < steps * 0.5;
    const k = offPhoto ? 0.3 : 1;
    return { lighter: (k * lighter) / Math.max(1, total), darker: (k * darker) / Math.max(1, total), offPhoto };
  });
  const L = per.map((p) => p.lighter), D = per.map((p) => p.darker);
  const sum = (v: number[]) => v.reduce((x, y) => x + y, 0);
  return sum(L) >= sum(D) ? { support: L, lighter: true } : { support: D, lighter: false };
}

/** The bright-patch method (a light page on a darker table), kept as one more candidate. */
function brightRegionQuad(G: Gradients): Quad | null {
  const { w, h, lum } = G;
  const n = w * h;
  const l8 = new Uint8Array(n);
  for (let i = 0; i < n; i++) l8[i] = lum[i];
  const thr = otsu(l8);
  const label = new Int32Array(n), stack = new Int32Array(n);
  let bestLabel = 0, bestSize = 0, next = 0;
  for (let s = 0; s < n; s++) {
    if (l8[s] <= thr || label[s]) continue;
    next++;
    let top = 0, size = 0;
    stack[top++] = s; label[s] = next;
    while (top) {
      const p = stack[--top]; size++;
      const x = p % w;
      for (const q of [x > 0 ? p - 1 : -1, x < w - 1 ? p + 1 : -1, p - w, p + w]) {
        if (q >= 0 && q < n && l8[q] > thr && !label[q]) { label[q] = next; stack[top++] = q; }
      }
    }
    if (size > bestSize) { bestSize = size; bestLabel = next; }
  }
  if (bestSize < n * 0.08 || bestSize > n * 0.97) return null;
  let tl = { x: 0, y: 0, v: Infinity }, br = { x: 0, y: 0, v: -Infinity }, tr = { x: 0, y: 0, v: -Infinity }, bl = { x: 0, y: 0, v: Infinity };
  for (let p = 0; p < n; p++) {
    if (label[p] !== bestLabel) continue;
    const x = p % w, y = (p - x) / w, s = x + y, d = x - y;
    if (s < tl.v) tl = { x, y, v: s };
    if (s > br.v) br = { x, y, v: s };
    if (d > tr.v) tr = { x, y, v: d };
    if (d < bl.v) bl = { x, y, v: d };
  }
  return [{ x: tl.x, y: tl.y }, { x: tr.x + 1, y: tr.y }, { x: br.x + 1, y: br.y + 1 }, { x: bl.x, y: bl.y + 1 }];
}

/** lighter: the document is lighter than what is around it (the usual case). */
const lumAt = (G: Gradients, x: number, y: number) => G.lum[Math.min(G.h - 1, Math.max(0, Math.round(y))) * G.w + Math.min(G.w - 1, Math.max(0, Math.round(x)))];

export interface Detection { quad: Quad; score: number; support: number[]; lighter: boolean }

/**
 * Finds a document (page, certificate, card, passport) in a small RGBA image. Returns its corners in that image's
 * pixels, or null when nothing convincing was found.
 */
export function detectDocument(rgba: Uint8ClampedArray | Uint8Array, w: number, h: number): Detection | null {
  const G = gradients(rgba, w, h);
  const e = edgePoints(G);
  if (e.count < 20) return null;
  const lines = houghLines(G, e);
  const imgArea = w * h;
  const candidates: Quad[] = [];
  // "Horizontal" lines have their normal pointing up or down (θ near 90°); "vertical" ones near 0° or 180°.
  const horiz = lines.filter((l) => Math.abs(l.theta - Math.PI / 2) < Math.PI / 4);
  const vert = lines.filter((l) => Math.abs(l.theta - Math.PI / 2) >= Math.PI / 4);
  const pairs = (ls: Line[], minGap: number) => {
    const out: [Line, Line][] = [];
    for (let i = 0; i < ls.length; i++) for (let j = i + 1; j < ls.length; j++) {
      if (angleDiff(ls[i].theta, ls[j].theta) > (35 * Math.PI) / 180) continue;
      if (Math.abs(signedRho(ls[j], ls[i].theta) - ls[i].rho) < minGap) continue;
      out.push([ls[i], ls[j]]);
    }
    return out;
  };
  for (const [h1, h2] of pairs(horiz, h * 0.12)) {
    for (const [v1, v2] of pairs(vert, w * 0.12)) {
      const pts = [intersect(h1, v1), intersect(h1, v2), intersect(h2, v2), intersect(h2, v1)];
      if (pts.some((p) => !p || p.x < -w * 0.08 || p.y < -h * 0.08 || p.x > w * 1.08 || p.y > h * 1.08)) continue;
      candidates.push(orderCorners(pts as Pt[]));
    }
  }
  const bright = brightRegionQuad(G);
  if (bright) candidates.push(bright);

  let best: Detection | null = null;
  for (const q of candidates) {
    if (!convex(q) || !sensibleAngles(q)) continue;
    const area = polyArea(q) / imgArea;
    if (area < 0.06 || area > 1.1) continue;
    const { support: sup, lighter } = sideSupport(G, q, e.thr);
    const mean = sup.reduce((a, b) => a + b, 0) / 4, min = Math.min(...sup);
    if (min < 0.3 || mean < 0.5) continue;
    // Edges that are really there count most; between two good outlines, prefer the larger (the page rather
    // than a box printed on it).
    const score = mean * 0.7 + min * 0.3 + 0.25 * Math.sqrt(Math.min(1, area));
    if (!best || score > best.score) best = { quad: q, score, support: sup, lighter };
  }
  if (!best) return null;
  best.quad = best.quad.map((p) => ({ x: Math.min(w, Math.max(0, p.x)), y: Math.min(h, Math.max(0, p.y)) })) as Quad;
  return best;
}

/** Back-compatible wrapper: the corners only. */
export function detectPage(rgba: Uint8ClampedArray | Uint8Array, w: number, h: number): Quad | null {
  return detectDocument(rgba, w, h)?.quad ?? null;
}

/**
 * Fits each side again on a larger copy of the photo (corners from a small copy are a few pixels out once scaled
 * up). `q` is in this image's pixels. Each side keeps its old position if too few edge points are found near it.
 */
export function refineQuad(rgba: Uint8ClampedArray | Uint8Array, w: number, h: number, q: Quad, lighter = true, band = Math.max(4, Math.max(w, h) / 120)): Quad {
  const G = gradients(rgba, w, h);
  const lines: ({ px: number; py: number; dx: number; dy: number } | null)[] = [0, 1, 2, 3].map((s) => {
    const a = q[s], b = q[(s + 1) % 4];
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    if (len < 10) return null;
    const ux = (b.x - a.x) / len, uy = (b.y - a.y) / len, nx = -uy, ny = ux;
    const pts: { x: number; y: number; wt: number }[] = [];
    // Skip the ends near the corners (rounded card corners, shadows).
    for (let k = Math.floor(len * 0.08); k < len * 0.92; k += 1) {
      const cx = a.x + ux * k, cy = a.y + uy * k;
      // Along the normal (pointing into the page), the edge points with the page's bright side inwards; of
      // those, the outermost local peak: a frame printed near the page's edge is further in, and the edge of the
      // page's shadow has its bright side the other way.
      const prof: { o: number; v: number }[] = [];
      for (let o = -band; o <= band; o += 0.5) {
        const x = Math.round(cx + nx * o), y = Math.round(cy + ny * o);
        if (x < 1 || y < 1 || x > w - 2 || y > h - 2) { prof.push({ o, v: 0 }); continue; }
        const i = y * w + x;
        const signed = (G.gx[i] * nx + G.gy[i] * ny) * (lighter ? 1 : -1);
        // Sobel on luminance: positive when brightness rises into the page. The colour channel has no sign, so
        // check brightness directly.
        const lin = lumAt(G, cx + nx * (o + 2), cy + ny * (o + 2)) - lumAt(G, cx + nx * (o - 2), cy + ny * (o - 2));
        prof.push({ o, v: (lighter ? lin > 1 : lin < -1) ? Math.abs(signed) : 0 });
      }
      const peak = Math.max(...prof.map((p) => p.v));
      if (peak <= 25) continue;
      let pick = -1;
      for (let j = 0; j < prof.length; j++) {
        const v = prof[j].v;
        if (v >= Math.max(25, peak * 0.35) && v >= (prof[j - 1]?.v ?? 0) && v >= (prof[j + 1]?.v ?? 0)) { pick = j; break; }
      }
      if (pick >= 0) pts.push({ x: cx + nx * prof[pick].o, y: cy + ny * prof[pick].o, wt: prof[pick].v });
    }
    if (pts.length < len * 0.3) return null;
    // Weighted total least squares line fit.
    const W = pts.reduce((s, p) => s + p.wt, 0);
    const mx = pts.reduce((s, p) => s + p.x * p.wt, 0) / W, my = pts.reduce((s, p) => s + p.y * p.wt, 0) / W;
    let sxx = 0, syy = 0, sxy = 0;
    for (const p of pts) { const dx = p.x - mx, dy = p.y - my; sxx += p.wt * dx * dx; syy += p.wt * dy * dy; sxy += p.wt * dx * dy; }
    const ang = 0.5 * Math.atan2(2 * sxy, sxx - syy);
    const dx = Math.cos(ang), dy = Math.sin(ang);
    // Keep the refit only if it stays close to the original side.
    if (Math.abs(dx * ux + dy * uy) < Math.cos((6 * Math.PI) / 180)) return null;
    return { px: mx, py: my, dx, dy };
  });
  const side = (s: number) => lines[s] ?? (() => { const a = q[s], b = q[(s + 1) % 4], len = Math.hypot(b.x - a.x, b.y - a.y) || 1; return { px: a.x, py: a.y, dx: (b.x - a.x) / len, dy: (b.y - a.y) / len }; })();
  const meet = (l1: ReturnType<typeof side>, l2: ReturnType<typeof side>, fallback: Pt): Pt => {
    const det = l1.dx * l2.dy - l1.dy * l2.dx;
    if (Math.abs(det) < 1e-6) return fallback;
    const t = ((l2.px - l1.px) * l2.dy - (l2.py - l1.py) * l2.dx) / det;
    const p = { x: l1.px + l1.dx * t, y: l1.py + l1.dy * t };
    // A corner that moves a long way is a bad fit: keep the old one.
    return Math.hypot(p.x - fallback.x, p.y - fallback.y) > band * 3 ? fallback : { x: Math.min(w, Math.max(0, p.x)), y: Math.min(h, Math.max(0, p.y)) };
  };
  // Corner i is where side i-1 (ending at it) meets side i (starting from it).
  return [0, 1, 2, 3].map((i) => meet(side((i + 3) % 4), side(i), q[i])) as Quad;
}
