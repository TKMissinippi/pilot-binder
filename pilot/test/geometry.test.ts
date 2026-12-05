import { describe, it, expect } from 'vitest';
import { applyH, enhance, homography, outputSize, otsu, warp, rotateQuadCW, type Quad } from '../src/scan/geometry';
import { detectPage } from '../src/scan/detect';
import { scene as photo, desks, letter } from './scenes';

/** Paints a white quad on a dark, slightly noisy background (a page on a table). */
function scene(w: number, h: number, q: Quad) {
  const px = new Uint8ClampedArray(w * h * 4);
  const inside = (x: number, y: number) => {
    // Point-in-convex-polygon by consistent cross-product sign.
    let sign = 0;
    for (let i = 0; i < 4; i++) {
      const a = q[i], b = q[(i + 1) % 4];
      const c = (b.x - a.x) * (y - a.y) - (b.y - a.y) * (x - a.x);
      if (c !== 0) { if (sign === 0) sign = Math.sign(c); else if (Math.sign(c) !== sign) return false; }
    }
    return true;
  };
  let seed = 7;
  const noise = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) % 20);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const v = inside(x + 0.5, y + 0.5) ? 225 + noise() : 50 + noise();
    const i = (y * w + x) * 4;
    px[i] = v; px[i + 1] = v; px[i + 2] = v - 10; px[i + 3] = 255;
  }
  return px;
}

describe('page finder', () => {
  it('finds the corners of a tilted page within a few pixels', () => {
    const q: Quad = [{ x: 60, y: 40 }, { x: 250, y: 70 }, { x: 230, y: 360 }, { x: 40, y: 330 }];
    const found = detectPage(scene(300, 400, q), 300, 400)!;
    expect(found).not.toBeNull();
    found.forEach((p, i) => {
      expect(Math.abs(p.x - q[i].x)).toBeLessThan(4);
      expect(Math.abs(p.y - q[i].y)).toBeLessThan(4);
    });
  });
  it('gives up (so the app uses a default crop) when there is no page', () => {
    const flat = new Uint8ClampedArray(100 * 100 * 4).fill(128);
    expect(detectPage(flat, 100, 100)).toBeNull();
  });
  it('Otsu splits two clear groups between them', () => {
    const t = otsu(Uint8Array.from([...Array(50).fill(40), ...Array(50).fill(220)]));
    expect(t).toBeGreaterThanOrEqual(40);
    expect(t).toBeLessThan(220);
  });
});

describe('straightening', () => {
  it('maps the output rectangle corners exactly onto the chosen corners', () => {
    const q: Quad = [{ x: 10, y: 20 }, { x: 200, y: 5 }, { x: 220, y: 300 }, { x: 0, y: 280 }];
    const { w, h } = outputSize(q);
    const H = homography(w, h, q);
    [[0, 0], [w, 0], [w, h], [0, h]].forEach(([x, y], i) => {
      const p = applyH(H, x, y);
      expect(p.x).toBeCloseTo(q[i].x, 6);
      expect(p.y).toBeCloseTo(q[i].y, 6);
    });
  });
  it('turns a tilted page into a flat white page with no table showing', () => {
    const q: Quad = [{ x: 60, y: 40 }, { x: 250, y: 70 }, { x: 230, y: 360 }, { x: 40, y: 330 }];
    const src = scene(300, 400, q);
    const { w, h } = outputSize(q, 400);
    const out = warp(src, 300, 400, q, w, h);
    let dark = 0;
    // Ignore a 2px border where bilinear sampling blends in the edge.
    for (let y = 2; y < h - 2; y++) for (let x = 2; x < w - 2; x++) if (out[(y * w + x) * 4] < 150) dark++;
    expect(dark).toBe(0);
    expect(h).toBeGreaterThan(w); // portrait page stays portrait
  });
  it('caps the output size for phone memory', () => {
    const big: Quad = [{ x: 0, y: 0 }, { x: 4000, y: 0 }, { x: 4000, y: 6000 }, { x: 0, y: 6000 }];
    const s = outputSize(big);
    expect(Math.max(s.w, s.h)).toBe(2200);
    expect(s.w / s.h).toBeCloseTo(4000 / 6000, 2);
  });
  it('refuses corners that do not make a shape', () => {
    const line: Quad = [{ x: 0, y: 0 }, { x: 10, y: 10 }, { x: 20, y: 20 }, { x: 30, y: 30 }];
    expect(() => homography(10, 10, line)).toThrow(/page shape/);
  });
});

describe('clean document look', () => {
  it('makes paper white and ink black', () => {
    const px = new Uint8ClampedArray(100 * 4);
    for (let i = 0; i < 100; i++) { const v = i < 10 ? 60 : 180; px.set([v, v, v, 255], i * 4); }
    const out = enhance(px, 100, 1);
    expect(out[0]).toBeLessThan(10);
    expect(out[50 * 4]).toBeGreaterThan(245);
  });
  it('keeps paper white and ink dark under uneven light and a grey photo on the page (it used to come out grey)', () => {
    // The page straightened to fill the frame, lit strongly from one corner: the far corner is half as bright.
    const w = 300, h = 400;
    const full: Quad = [{ x: 0, y: 0 }, { x: w, y: 0 }, { x: w, y: h }, { x: 0, y: h }];
    const src = photo({ w, h, quad: full, desk: desks.dark, light: 0.5, noise: 6 });
    // A grey photo printed in the top half.
    for (let y = 60; y < 160; y++) for (let x = 40; x < 260; x++) { const i = (y * w + x) * 4; src[i] = src[i + 1] = src[i + 2] = 90 + ((x * y) % 60); }
    const out = enhance(src, w, h, 'document');
    const paper: number[] = [], ink: number[] = [];
    for (let y = 200; y < h - 20; y++) for (let x = 30; x < w - 30; x++) {
      // Paper: no text within 3 pixels (the photo's blur blends the letters' edges). Ink: the middle of a letter.
      const near = [-3, 0, 3].flatMap((dy) => [-3, 0, 3].map((dx) => letter((x + dx + 0.5) / w, (y + dy + 0.5) / h)[0] > 200));
      if (near.every(Boolean)) paper.push(out[(y * w + x) * 4]);
      else if ([-1, 0, 1].every((d) => letter((x + d + 0.5) / w, (y + d + 0.5) / h)[0] < 100)) ink.push(out[(y * w + x) * 4]);
    }
    const mean = (a: number[]) => a.reduce((s, v) => s + v, 0) / a.length;
    paper.sort((a, b) => a - b);
    expect(paper[Math.floor(paper.length * 0.1)]).toBeGreaterThan(235); // 90% of the paper is white, corner included
    expect(mean(ink)).toBeLessThan(110);                                 // text is dark (letter edges blend a little)
  });
  it('colour look: the paper turns white, coloured ink keeps its colour', () => {
    const px = new Uint8ClampedArray(64 * 64 * 4);
    for (let i = 0; i < 64 * 64; i++) px.set(i % 64 < 8 ? [40, 60, 170, 255] : [200, 190, 170, 255], i * 4);
    const out = enhance(px, 64, 64, 'colour');
    expect(out[(30 * 64 + 40) * 4]).toBeGreaterThan(245);           // paper
    const [r, g, b] = out.subarray((30 * 64 + 2) * 4, (30 * 64 + 2) * 4 + 3);
    expect(b).toBeGreaterThan(r + 60); expect(b).toBeGreaterThan(g + 40); // blue ink stays blue
  });
  it('rotating a quad keeps corner order (top-left first)', () => {
    const q: Quad = [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 20 }, { x: 0, y: 20 }];
    expect(rotateQuadCW(q, 20)).toEqual([{ x: 0, y: 0 }, { x: 20, y: 0 }, { x: 20, y: 10 }, { x: 0, y: 10 }]);
  });
});
