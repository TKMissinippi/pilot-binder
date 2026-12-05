import { describe, it, expect } from 'vitest';
import { detectDocument, refineQuad } from '../src/scan/detect';
import type { Quad } from '../src/scan/geometry';
import { scene, desks, card, framed, cornerError, type SceneOpts } from './scenes';

const W = 300, H = 400;
const scale = (q: Quad, k: number) => q.map((p) => ({ x: p.x * k, y: p.y * k })) as Quad;
const tilted: Quad = [{ x: 50, y: 60 }, { x: 245, y: 45 }, { x: 262, y: 330 }, { x: 38, y: 350 }];
const persp: Quad = [{ x: 80, y: 70 }, { x: 225, y: 75 }, { x: 270, y: 360 }, { x: 30, y: 350 }];
const portraitCard: Quad = [{ x: 90, y: 80 }, { x: 215, y: 70 }, { x: 230, y: 330 }, { x: 85, y: 335 }];
const turned: Quad = [{ x: 140, y: 30 }, { x: 285, y: 150 }, { x: 160, y: 380 }, { x: 15, y: 250 }]; // about 40° round

const cases: [string, Omit<SceneOpts, 'w' | 'h'>][] = [
  ['a letter on a dark desk', { quad: tilted }],
  ['a white page on a white desk (no shadow)', { quad: tilted, desk: desks.white, light: 0.2 }],
  ['a white page on a white desk, with its shadow', { quad: tilted, desk: desks.white, shadow: true, light: 0.25 }],
  ['a page on a wood desk, in perspective', { quad: persp, desk: desks.wood, light: 0.3 }],
  ['a page on a beige desk', { quad: tilted, desk: desks.beige, light: 0.15 }],
  ['a page under strong uneven light', { quad: persp, desk: desks.grey, light: 0.45 }],
  ['a business card with a photo, on a white desk, with its shadow', { quad: portraitCard, desk: desks.white, doc: card, shadow: true, light: 0.2 }],
  ['a business card on wood', { quad: portraitCard, desk: desks.wood, doc: card }],
  ['a form with a printed frame near its edge', { quad: tilted, desk: desks.grey, doc: framed }],
  ['a page turned about 40 degrees', { quad: turned, desk: desks.wood }],
];

describe('finding the document', () => {
  for (const [name, o] of cases) {
    it(`finds ${name}`, () => {
      const d = detectDocument(scene({ w: W, h: H, noise: 10, ...o }), W, H);
      expect(d, 'found').not.toBeNull();
      expect(cornerError(d!.quad, o.quad)).toBeLessThan(5);
    });
  }
  it('finds nothing on an empty desk, so the pilot is not shown a made-up outline', () => {
    const off: Quad = [{ x: -500, y: -500 }, { x: -490, y: -500 }, { x: -490, y: -490 }, { x: -500, y: -490 }];
    expect(detectDocument(scene({ w: W, h: H, quad: off, desk: desks.wood, light: 0.3 }), W, H)).toBeNull();
    expect(detectDocument(new Uint8ClampedArray(W * H * 4).fill(128), W, H)).toBeNull();
  });
});

describe('fitting the corners on a larger copy', () => {
  for (const [name, o] of [cases[2], cases[6], cases[8]]) {
    it(`places the corners of ${name} within a few pixels of 1200`, () => {
      const k = 3;
      const big = scene({ w: W * k, h: H * k, noise: 10, ...o, quad: scale(o.quad, k) });
      const small = scene({ w: W, h: H, noise: 10, ...o });
      const d = detectDocument(small, W, H)!;
      const refined = refineQuad(big, W * k, H * k, scale(d.quad, k), d.lighter);
      expect(cornerError(refined, scale(o.quad, k))).toBeLessThan(4);
    });
  }
});
