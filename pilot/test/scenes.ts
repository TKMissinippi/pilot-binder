// Made-up phone photos of documents for the scanner tests: a document drawn in perspective on a desk, with uneven
// light, a soft shadow, sensor noise and a little blur. Deterministic (seeded), so a test always sees the same photo.
import { homography, type Quad } from '../src/scan/geometry';

export interface SceneOpts {
  w: number; h: number; quad: Quad;
  /** The document's own look at (u, v) in 0..1 across and down, as RGB. */
  doc?: (u: number, v: number) => [number, number, number];
  /** The desk at (x, y). */
  desk?: (x: number, y: number) => [number, number, number];
  /** Light falling off from top-left to bottom-right: 0 even, 0.4 strong. */
  light?: number;
  shadow?: boolean;
  noise?: number;
  seed?: number;
}

function invert3(m: number[]): number[] {
  const [a, b, c, d, e, f, g, h, i] = m;
  const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g;
  const det = a * A + b * B + c * C;
  return [A / det, -(b * i - c * h) / det, (b * f - c * e) / det, B / det, (a * i - c * g) / det, -(a * f - c * d) / det, C / det, -(a * h - b * g) / det, (a * e - b * d) / det];
}

const rng = (seed: number) => () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);

/** Text-like lines and a heading on white paper. */
export const letter = (u: number, v: number): [number, number, number] => {
  const paper: [number, number, number] = [246, 244, 238];
  if (u < 0.08 || u > 0.92 || v < 0.06 || v > 0.94) return paper;
  if (v < 0.12) return u < 0.6 && (Math.floor(u * 90) % 4 !== 0) ? [30, 30, 35] : paper; // heading
  const line = (v - 0.16) / 0.035;
  if (line < 0 || line % 1 > 0.42) return paper;
  const len = 0.5 + 0.4 * Math.abs(Math.sin(Math.floor(line) * 2.3));
  if (u > 0.08 + len * 0.84) return paper;
  return Math.floor(u * 160) % 5 === 0 ? paper : [40, 40, 48]; // gaps between letters
};

/** A business card: white with a big grey photo on the left half and dark text on the right. */
export const card = (u: number, v: number): [number, number, number] => {
  const white: [number, number, number] = [240, 240, 236];
  if (u > 0.06 && u < 0.5 && v > 0.08 && v < 0.92) {
    const g = 120 + 80 * Math.sin(u * 30) * Math.cos(v * 20);
    return [g, g, g];
  }
  if (u > 0.6 && u < 0.9 && ((v > 0.3 && v < 0.42) || (v > 0.55 && v < 0.6) || (v > 0.66 && v < 0.7))) return Math.floor(u * 120) % 4 === 0 ? white : [25, 25, 25];
  return white;
};

/** A form with a printed frame close to the paper's edge (many Transport Canada forms). */
export const framed = (u: number, v: number): [number, number, number] => {
  const inFrame = (u > 0.035 && u < 0.045) || (u > 0.955 && u < 0.965) || (v > 0.03 && v < 0.038) || (v > 0.962 && v < 0.97);
  const within = u > 0.035 && u < 0.965 && v > 0.03 && v < 0.97;
  return inFrame && within ? [20, 20, 20] : letter(u, v);
};

export const desks = {
  dark: (): [number, number, number] => [52, 46, 40],
  white: (x: number, y: number): [number, number, number] => { const t = 222 + 6 * Math.sin(x * 0.05 + y * 0.02); return [t, t, t - 3]; },
  wood: (x: number, y: number): [number, number, number] => { const g = Math.sin(y * 0.09 + Math.sin(x * 0.01) * 3) * 18; return [168 + g, 120 + g * 0.8, 78 + g * 0.5]; },
  beige: (): [number, number, number] => [228, 214, 186],
  grey: (): [number, number, number] => [150, 150, 150],
};

export function scene(o: SceneOpts): Uint8ClampedArray {
  const { w, h, quad } = o;
  const doc = o.doc ?? letter, desk = o.desk ?? desks.dark;
  const toDoc = invert3(homography(1, 1, quad)); // photo pixel -> (u, v)
  const uv = (x: number, y: number) => {
    const z = toDoc[6] * x + toDoc[7] * y + toDoc[8];
    return [(toDoc[0] * x + toDoc[1] * y + toDoc[2]) / z, (toDoc[3] * x + toDoc[4] * y + toDoc[5]) / z];
  };
  const shadowOff = Math.max(w, h) * 0.012;
  const out = new Float32Array(w * h * 3);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let r = 0, g = 0, b = 0;
    for (const [sx, sy] of [[0.25, 0.25], [0.75, 0.25], [0.25, 0.75], [0.75, 0.75]]) { // 4 samples: smooth edges
      const [u, v] = uv(x + sx, y + sy);
      let c: [number, number, number];
      if (u >= 0 && u <= 1 && v >= 0 && v <= 1) c = doc(u, v);
      else {
        c = desk(x + sx, y + sy);
        if (o.shadow) { const [su, sv] = uv(x + sx - shadowOff, y + sy - shadowOff); if (su >= -0.01 && su <= 1.01 && sv >= -0.01 && sv <= 1.01) c = [c[0] * 0.72, c[1] * 0.72, c[2] * 0.72]; }
      }
      r += c[0] / 4; g += c[1] / 4; b += c[2] / 4;
    }
    const lit = 1 - (o.light ?? 0) * ((x / w + y / h) / 2);
    const i = (y * w + x) * 3;
    out[i] = r * lit; out[i + 1] = g * lit; out[i + 2] = b * lit;
  }
  // A little lens blur, then sensor noise.
  const blurred = new Float32Array(out.length);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) for (let c = 0; c < 3; c++) {
    let s = 0, n = 0;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const xx = x + dx, yy = y + dy;
      if (xx >= 0 && yy >= 0 && xx < w && yy < h) { s += out[(yy * w + xx) * 3 + c]; n++; }
    }
    blurred[(y * w + x) * 3 + c] = s / n;
  }
  const rand = rng(o.seed ?? 11);
  const px = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    const nz = ((rand() + rand() + rand()) / 3 - 0.5) * 2 * (o.noise ?? 8);
    px[i * 4] = blurred[i * 3] + nz; px[i * 4 + 1] = blurred[i * 3 + 1] + nz; px[i * 4 + 2] = blurred[i * 3 + 2] + nz; px[i * 4 + 3] = 255;
  }
  return px;
}

/** The largest distance between found and true corners, in pixels. */
export const cornerError = (a: Quad, b: Quad) => Math.max(...a.map((p, i) => Math.hypot(p.x - b[i].x, p.y - b[i].y)));
