// Reading a table's cells from its ruling lines (lib/formGrid.ts): every row and column, faint and broken lines,
// pale artwork behind the form, tick boxes close under a row line, and cells open at one end. Every picture here is
// drawn in the test; nothing is a real form.
import { describe, it, expect } from 'vitest';
import { ridgeLines, gridCells, squaresOf, skewOf, type HL, type VL } from '../src/lib/formGrid.js';
import { levelLines, findBoxes } from '../src/lib/formDetect.js';
import type { Word } from '../src/lib/doctext.js';

/** A white picture to draw on. */
function canvas(w: number, h: number, paper = 250) {
  const g = new Uint8Array(w * h).fill(paper);
  const put = (x: number, y: number, v: number) => { if (x >= 0 && x < w && y >= 0 && y < h) g[y * w + x] = Math.min(g[y * w + x], v); };
  return {
    g, w, h,
    hline(x0: number, x1: number, y: number, v = 20, t = 2) { for (let x = x0; x <= x1; x++) for (let k = 0; k < t; k++) put(x, y + k, v); },
    vline(x: number, y0: number, y1: number, v = 20, t = 2) { for (let y = y0; y <= y1; y++) for (let k = 0; k < t; k++) put(x + k, y, v); },
    box(x0: number, y0: number, x1: number, y1: number, v = 20, t = 2) { this.hline(x0, x1, y0, v, t); this.hline(x0, x1 + t - 1, y1, v, t); this.vline(x0, y0, y1, v, t); this.vline(x1, y0, y1, v, t); },
    fill(x0: number, y0: number, x1: number, y1: number, v: number) { for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) g[y * w + x] = v; },
  };
}
/** The cells of a picture, as the detector reads a scan: lines, then the grid. */
function cellsIn(c: ReturnType<typeof canvas>, unit = 14) {
  const { h, v } = levelLines(ridgeLines(c.g, c.w, c.h, unit), 2, 3);
  return gridCells(h, v, 3, 4.5, 1.5);
}
const grid = (c: ReturnType<typeof canvas>, xs: number[], ys: number[], v = 20) => {
  for (const y of ys) c.hline(xs[0], xs[xs.length - 1] + 1, y, v);
  for (const x of xs) c.vline(x, ys[0], ys[ys.length - 1] + 1, v);
};

describe('reading a table cell by cell', () => {
  const xs = [40, 160, 240, 420, 520], ys = [40, 80, 120, 160, 200, 240];

  it('finds every cell of every row and column', () => {
    const c = canvas(560, 280);
    grid(c, xs, ys);
    const cells = cellsIn(c);
    expect(cells).toHaveLength(20);
    for (let i = 0; i + 1 < xs.length; i++) for (let j = 0; j + 1 < ys.length; j++) {
      expect(cells.some((b) => Math.abs(b.x - xs[i]) <= 2 && Math.abs(b.y - ys[j]) <= 2 && Math.abs(b.w - (xs[i + 1] - xs[i])) <= 3 && Math.abs(b.h - 40) <= 3)).toBe(true);
    }
  });

  it('still finds them when the lines are faint and broken by small gaps', () => {
    const c = canvas(560, 280);
    grid(c, xs, ys, 150); // light grey lines on white paper
    // A crease takes two pixels out of every line.
    c.fill(300, 0, 301, 279, 250); c.fill(0, 140, 559, 141, 250);
    expect(cellsIn(c)).toHaveLength(20);
  });

  it('is not cut up by pale artwork behind the form', () => {
    const c = canvas(560, 280);
    grid(c, xs, ys);
    // A watermark: far paler than the table's lines, crossing several cells.
    c.vline(300, 30, 250, 232); c.hline(30, 540, 100, 232); c.hline(30, 540, 185, 235);
    const lines = ridgeLines(c.g, c.w, c.h, 14);
    // Kept as a line if at all, it is marked pale, and a pale line is not a cell's side.
    expect(lines.filter((l) => Math.abs(l.x0 - 300) <= 2 && Math.abs(l.x1 - 300) <= 2).every((l) => l.pale)).toBe(true);
    expect(cellsIn(c)).toHaveLength(20);
  });

  it('takes the edge of a tinted label cell for a wall', () => {
    const c = canvas(400, 120);
    c.fill(40, 40, 160, 80, 190); // a grey label cell
    c.box(40, 40, 360, 80);
    c.vline(160, 40, 80, 160, 1); // the thin pale line where the tint stops
    const cells = cellsIn(c);
    expect(cells).toHaveLength(2);
    expect(cells.some((b) => Math.abs(b.x - 160) <= 2 && Math.abs(b.w - 200) <= 3)).toBe(true);
  });

  it('cuts a cell at upright lines standing on one edge of it (date boxes under a label strip)', () => {
    // One cell 300 wide and 90 high; two lines stand on its bottom edge, 60 high, and do not reach the top.
    const h: HL[] = [{ y: 0, x0: 0, x1: 300 }, { y: 90, x0: 0, x1: 300 }];
    const v: VL[] = [{ x: 0, y0: 0, y1: 90 }, { x: 300, y0: 0, y1: 90 }, { x: 200, y0: 0, y1: 60 }, { x: 250, y0: 0, y1: 60 }];
    const cells = gridCells(h, v, 1, 2.5).sort((a, b) => a.x - b.x);
    expect(cells.map((b) => [b.x, b.w, b.h])).toEqual([[0, 200, 60], [200, 50, 60], [250, 50, 60]]);
    // A single short stroke between two letter spaces is not a wall.
    const two = gridCells(h, [...v.slice(0, 2), { x: 150, y0: 0, y1: 45 }], 1, 2.5);
    expect(two).toHaveLength(1);
  });
});

describe('small squares (tick boxes)', () => {
  it('finds a tick box that sits close under a row line, by its own four sides', () => {
    const c = canvas(400, 120);
    c.hline(20, 380, 40, 20, 3); // the table's row line
    c.box(100, 47, 113, 60); // a 14 px tick box four pixels under it
    c.box(200, 47, 213, 60);
    const unit = 14;
    const all = ridgeLines(c.g, c.w, c.h, unit, 9, true);
    const { h, v } = levelLines(all, 2);
    const sq = squaresOf(h, v, 8, 28, 2.5).sort((a, b) => a.x - b.x);
    expect(sq).toHaveLength(2);
    expect(sq[0]).toMatchObject({ x: expect.closeTo(100.5, 0), w: expect.closeTo(13, 0) });
    // The row line is still one line at its own height: the boxes under it did not drag it down.
    const row = all.filter((l) => l.x1 - l.x0 > 300);
    expect(row).toHaveLength(1);
    expect(Math.abs(row[0].y0 - 41)).toBeLessThanOrEqual(1);
  });

  it('places each square by its own lines, not by others nearly level with it', () => {
    const h: HL[] = [], v: VL[] = [];
    const sq = (x: number, y: number, s: number) => { h.push({ y, x0: x, x1: x + s }, { y: y + s, x0: x, x1: x + s }); v.push({ x, y0: y, y1: y + s }, { x: x + s, y0: y, y1: y + s }); };
    sq(10, 10, 10); sq(40, 11.5, 10); sq(70, 9, 10);
    const out = squaresOf(h, v, 4, 14, 1.2).sort((a, b) => a.x - b.x);
    expect(out.map((b) => [b.x, b.y, b.w, b.h])).toEqual([[10, 10, 10, 10], [40, 11.5, 10, 10], [70, 9, 10, 10]]);
  });

  it('does not take the edge of a small dark blob for lines', () => {
    const c = canvas(200, 100);
    c.fill(80, 40, 95, 56, 0);
    expect(ridgeLines(c.g, c.w, c.h, 14)).toHaveLength(0);
  });
});

describe('a crooked scan', () => {
  it('measures how far the long lines lean', () => {
    const lines = [{ x0: 0, y0: 0, x1: 400, y1: 4 }, { x0: 0, y0: 50, x1: 400, y1: 54 }, { x0: 10, y0: 0, x1: 9, y1: 100 }];
    expect(skewOf(lines)).toBeCloseTo(0.01, 3);
    expect(skewOf([{ x0: 0, y0: 0, x1: 30, y1: 3 }])).toBe(0); // too short to vote
  });
});

describe('what counts as an answer box', () => {
  const word = (t: string, x: number, y: number): Word => ({ t, x, y, w: t.length * 5, h: 8 });
  const rect = (x: number, y: number, w: number, h: number) => [{ x0: x, y0: y, x1: x + w, y1: y }, { x0: x, y0: y + h, x1: x + w, y1: y + h }, { x0: x, y0: y, x1: x, y1: y + h }, { x0: x + w, y0: y, x1: x + w, y1: y + h }];
  const page = { w: 612, h: 792 };

  it('a row label with blanks further along the row is not one, unless it asks for more', () => {
    // Two rows of [label 200 wide][blank 60][blank 60]: "Start malfunctions:" heads the rows after it, "Other" is filled in.
    const lines = [...rect(50, 500, 200, 20), ...rect(250, 500, 60, 20), ...rect(310, 500, 60, 20), ...rect(50, 480, 200, 20), ...rect(250, 480, 60, 20), ...rect(310, 480, 60, 20)];
    const words = [word('Start', 55, 506), word('malfunctions:', 85, 506), word('Other', 55, 486)];
    const boxes = findBoxes(lines, words, page);
    expect(boxes.filter((b) => b.x >= 250)).toHaveLength(4);
    const inLabels = boxes.filter((b) => b.x < 250);
    expect(inLabels).toHaveLength(1);
    expect(inLabels[0].y).toBeCloseTo(480, 0); // the room after "Other", not after "Start malfunctions:"
  });

  it('one line with two captions under it, well apart, is two answers, each named after its caption', () => {
    const lines = [{ x0: 100, y0: 300, x1: 400, y1: 300 }];
    const words = [word('Signed', 100, 320), word('at', 135, 320), word('City', 100, 288), word('Country', 280, 288)];
    const boxes = findBoxes(lines, words, page);
    expect(boxes).toHaveLength(2);
    expect(boxes.map((b) => b.label)).toEqual(['City', 'Country']);
    expect(boxes[1].x).toBeCloseTo(278, 0);
  });
});
