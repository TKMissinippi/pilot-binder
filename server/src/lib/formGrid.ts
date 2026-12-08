// Ruling lines and table grids on a form's page (used by lib/formDetect.ts).
//
// Two jobs, both plain arithmetic on numbers (no PDF or OCR library is touched here):
//
// 1. ridgeLines: the straight printed lines in a picture of a page. A printed line is a thin dark ridge: darker
//    than the paper a little way off on BOTH sides of it. That holds whatever the lighting (a phone photo is darker
//    on one side), and it does not hold inside a shaded band, a photo or a filled shape. Security artwork behind a
//    form (the pale guilloche pattern and watermark of a licence booklet) does make ridges, but pale ones and short
//    ones: a line is kept only when it is long, thin and about as dark as the page's other long lines.
//
// 2. gridCells: every cell of every table those lines make. The lines are laid over the page as a grid of columns
//    and rows; each little square of that grid is joined to its neighbour wherever no line runs between them, and
//    what is left closed on all sides is a cell. So a table is read cell by cell, every row and every column, a cell
//    that spans two columns comes out as one cell, and a line that is broken or faint for part of its length still
//    counts as long as most of it is there.
import type { Line } from './doctext.js';

export interface Box { x: number; y: number; w: number; h: number }
export interface HL { y: number; x0: number; x1: number; /** How solid a line seen in a picture is (see PxLine). */ q?: number; /** Much paler than the page's lines: not a cell's side. */ pale?: boolean }   // a level line
export interface VL { x: number; y0: number; y1: number }   // an upright line
/** A line seen in a picture, in pixels (origin top-left): t its thickness, c how much darker than the paper beside
 *  it, q how solid it is from end to end (1: unbroken; the feet of a row of letters, run together, are full of gaps). */
export type PxLine = Line & { t: number; c: number; q: number; pale?: boolean };

// ---------- 1. Lines in a picture ----------
function percentile(hist: Uint32Array | number[], share: number): number {
  let n = 0; for (let i = 0; i < hist.length; i++) n += hist[i];
  let acc = 0;
  for (let i = 0; i < hist.length; i++) { acc += hist[i]; if (acc >= n * share) return i; }
  return hist.length - 1;
}

/** The paper's grey level and the ink's, from the picture as a whole. */
export function levels(gray: Uint8Array): { paper: number; ink: number } {
  const hist = new Uint32Array(256);
  const step = gray.length > 2_000_000 ? 3 : 1;
  for (let i = 0; i < gray.length; i += step) hist[gray[i]]++;
  return { paper: percentile(hist, 0.9), ink: percentile(hist, 0.01) };
}

interface Seg { a: number; b: number; ja: number; jb: number; first: number; last: number; ink: number; sum: number; span: number; rim: number }

/** The straight lines of a picture, level and upright (a few degrees of slant are followed, and the slant is kept
 *  in the line's end points). unit: 7 points on the page, in pixels (the side of a small tick box), which sets how
 *  thick a line may be; minRun: the shortest line worth keeping, in pixels (the unit unless given). */
export function ridgeLines(gray: Uint8Array, w: number, h: number, unit: number, minRun = unit, close = false): PxLine[] {
  const { paper, ink } = levels(gray);
  // How far to the side the paper is looked for: more than the thickest line (a third of the shortest length,
  // so about 2.3 points), and how much darker than it a line's pixel must be. The bar is set low on purpose: a line
  // faded for part of its length must still be followed. Pale artwork that passes it is weeded out further down.
  const k = Math.max(2, Math.round(unit / 3));
  // close: the paper may be nearer as well. A thin line with another close beside it (a tick box just under a row
  // line) is found that way, and so are more of the strokes of letters: for looking for small squares only.
  const k2 = close ? Math.max(2, Math.round(k * 0.6)) : k;
  const delta = Math.max(8, Math.round((paper - ink) * 0.1));
  const rowRun = Math.max(4, Math.min(Math.round(unit / 2), minRun)); // one pixel row of a slanted line is shorter than the line
  const gap = Math.max(2, Math.round(unit / 9));
  const maxThick = Math.max(4, Math.round(unit * 0.45));
  const out: PxLine[] = [];
  const RIM = 1000; // added to a pixel's darkness to say it is the rim of a dark block, not a line
  const rimmed = new Set<PxLine>();

  // len: along the line; across: the other way. at(i, j): how much darker pixel i of row j is than both sides.
  const sweep = (len: number, across: number, at: (i: number, j: number) => number, emit: (s: Seg) => void) => {
    let open: Seg[] = [];
    for (let j = 0; j < across; j++) {
      const next: Seg[] = [];
      let start = -1, miss = 0, sum = 0, n = 0, rims = 0;
      const close = (end: number) => {
        if (end - start + 1 >= rowRun) {
          // (A short run well inside a long line's reach belongs to it only when it lies right against it and the line
          // is still thin: the top of a tick box two rows under a table's row line is a line of its own.)
          const s = open.find((o) => o.last >= j - 2 && start <= o.b + 3 && end >= o.a - 3
            && !(start > o.a + 3 && end < o.b - 3 && (end - start) * 3 < o.b - o.a && (o.last < j - 1 || j - o.first >= maxThick)));
          if (s) {
            if (start < s.a) { s.a = start; s.ja = j; }
            if (end > s.b) { s.b = end; s.jb = j; }
            s.last = j; s.ink += n; s.sum += sum; s.span += end - start + 1; s.rim += rims;
            if (!next.includes(s)) next.push(s);
          } else next.push({ a: start, b: end, ja: j, jb: j, first: j, last: j, ink: n, sum, span: end - start + 1, rim: rims });
        }
        start = -1; miss = 0; sum = 0; n = 0; rims = 0;
      };
      for (let i = 0; i <= len; i++) {
        let c = i < len ? at(i, j) : 0;
        if (c >= RIM) { c -= RIM; rims++; }
        if (c >= delta) { if (start < 0) start = i; miss = 0; sum += c; n++; }
        else if (start >= 0 && (++miss > gap || i === len)) close(i - miss);
      }
      for (const o of open) if (!next.includes(o)) { if (o.last < j - 2) emit(o); else next.push(o); }
      open = next;
    }
    for (const o of open) emit(o);
  };
  const keep = (s: Seg) => s.b - s.a + 1 >= minRun && s.ink / (s.b - s.a + 1) <= maxThick;
  const thick = (s: Seg) => Math.max(1, s.ink / (s.b - s.a + 1));
  // The edge of a solid dark block counts as a line too (a black heading bar is the top of the cell under it, and a
  // very thick border is two edges): dark here, paper two pixels on, and still dark a little way back. Only a
  // strong edge: the rim of pale artwork is not one.
  const strong = Math.max(40, Math.round((paper - ink) * 0.45));
  const rim = (g: number, near: number, back: number) => (near - g >= strong && back - g < delta ? near - g + RIM : 0);
  const up = (x: number, y: number) => {
    const g = gray[y * w + x], a = Math.max(gray[Math.max(0, y - k) * w + x], gray[Math.max(0, y - k2) * w + x]), b = Math.max(gray[Math.min(h - 1, y + k) * w + x], gray[Math.min(h - 1, y + k2) * w + x]);
    const r = Math.min(a, b) - g;
    if (r >= delta) return r;
    return Math.max(rim(g, gray[Math.min(h - 1, y + 2) * w + x], a), rim(g, gray[Math.max(0, y - 2) * w + x], b));
  };
  const side = (x: number, y: number) => {
    const g = gray[y * w + x], a = Math.max(gray[y * w + Math.max(0, x - k)], gray[y * w + Math.max(0, x - k2)]), b = Math.max(gray[y * w + Math.min(w - 1, x + k)], gray[y * w + Math.min(w - 1, x + k2)]);
    const r = Math.min(a, b) - g;
    if (r >= delta) return r;
    return Math.max(rim(g, gray[y * w + Math.min(w - 1, x + 2)], a), rim(g, gray[y * w + Math.max(0, x - 2)], b));
  };
  // A line's ends are found on the first pixel row that reaches them (the top of the line there), so its middle
  // is half its thickness further on. A slanted line's two ends sit on different rows: the slant is kept. A line
  // whose ends are no further apart than it is thick is level: a thick or blurred line has ragged ends.
  const ends = (s: Seg): [number, number] => {
    const t = thick(s);
    if (Math.abs(s.jb - s.ja) <= t + 1) { const m = (s.first + s.last) / 2; return [m, m]; }
    return [s.ja + (t - 1) / 2, s.jb + (t - 1) / 2];
  };
  // (The rim of a small dark blob, a letter's stroke or a filled square, is not a line.)
  const add = (s: Seg, l: PxLine) => { const rim = s.rim > s.ink / 2; if (rim && s.b - s.a + 1 < unit * 4) return; out.push(l); if (rim) rimmed.add(l); };
  sweep(w, h, (x, y) => up(x, y), (s) => { if (keep(s)) { const [a, b] = ends(s); add(s, { x0: s.a, y0: a, x1: s.b, y1: b, t: thick(s), c: s.sum / s.ink, q: s.ink / s.span }); } });
  sweep(h, w, (y, x) => side(x, y), (s) => { if (keep(s)) { const [a, b] = ends(s); add(s, { x0: a, y0: s.a, x1: b, y1: s.b, t: thick(s), c: s.sum / s.ink, q: s.ink / s.span }); } });
  // What is far paler than the page's long lines is artwork behind the form (a watermark, the shadow of the page's
  // other side), and is dropped. What is merely a good deal paler is marked: a thin line to write on is often
  // paler than the table borders, so it stays a line, but it is not taken for the side of a cell (the upright
  // edge of a building in a watermark would otherwise cut a cell in two).
  // (The rim of a black bar is far darker than any line, and is left out of the reckoning.)
  const long = out.filter((l) => !rimmed.has(l) && Math.hypot(l.x1 - l.x0, l.y1 - l.y0) >= unit * 5).sort((a, b) => a.c - b.c);
  if (!long.length) return out;
  const total = long.reduce((s, l) => s + Math.hypot(l.x1 - l.x0, l.y1 - l.y0), 0);
  let acc = 0, ref = long[long.length - 1].c;
  for (const l of long) { acc += Math.hypot(l.x1 - l.x0, l.y1 - l.y0); if (acc >= total * 0.5) { ref = l.c; break; } }
  // (Not the edge of a tinted cell, though: a thin pale line with grey on one side of it and paper on the other,
  // all the way along, is where a shaded label cell meets the blank beside it.)
  const step = Math.max(20, Math.round((paper - ink) * 0.15));
  const stepped = (l: PxLine) => {
    if (l.q < 0.9) return false;
    const level = Math.abs(l.x1 - l.x0) >= Math.abs(l.y1 - l.y0), d = k + Math.ceil(l.t / 2);
    let yes = 0;
    const at = (x: number, y: number) => gray[Math.min(h - 1, Math.max(0, Math.round(y))) * w + Math.min(w - 1, Math.max(0, Math.round(x)))];
    for (let i = 1; i <= 9; i++) {
      const x = l.x0 + ((l.x1 - l.x0) * i) / 10, y = l.y0 + ((l.y1 - l.y0) * i) / 10;
      if (Math.abs(level ? at(x, y - d) - at(x, y + d) : at(x - d, y) - at(x + d, y)) >= step) yes++;
    }
    return yes >= 8;
  };
  for (const l of out) if (l.c < ref * 0.4 && !stepped(l)) l.pale = true;
  return out.filter((l) => l.c >= ref * 0.12);
}
// ---------- A crooked scan ----------
/** How far the page's lines lean, in radians (positive: a level line rises to the right in page points). The long
 *  lines vote, each by its length; a page with no long lines does not lean. */
export function skewOf(lines: Line[], minLen = 60): number {
  const votes: [number, number][] = [];
  for (const l of lines) {
    const dx = l.x1 - l.x0, dy = l.y1 - l.y0, len = Math.hypot(dx, dy);
    if (len < minLen) continue;
    if (Math.abs(dy) <= Math.abs(dx) * 0.12) votes.push([Math.atan2(dx < 0 ? -dy : dy, Math.abs(dx)), len]);
    else if (Math.abs(dx) <= Math.abs(dy) * 0.12) votes.push([-Math.atan2(dy < 0 ? -dx : dx, Math.abs(dy)), len]);
  }
  if (!votes.length) return 0;
  votes.sort((a, b) => a[0] - b[0]);
  const total = votes.reduce((s, v) => s + v[1], 0);
  let acc = 0;
  for (const [a, len] of votes) { acc += len; if (acc >= total / 2) return a; }
  return 0;
}
/** Turns a point about a centre by an angle. */
export function turn(x: number, y: number, cx: number, cy: number, a: number): [number, number] {
  const c = Math.cos(a), s = Math.sin(a);
  return [cx + (x - cx) * c - (y - cy) * s, cy + (x - cx) * s + (y - cy) * c];
}

// ---------- 2. From lines to cells ----------
function cluster(values: number[], tol: number): number[] {
  const s = [...values].sort((a, b) => a - b);
  const out: number[] = [];
  let sum = 0, n = 0, first = 0;
  for (const v of s) {
    if (n && v - first > tol) { out.push(sum / n); sum = 0; n = 0; }
    if (!n) first = v;
    sum += v; n++;
  }
  if (n) out.push(sum / n);
  return out;
}
/** Which lines are one and the same line. Pieces of one line lie end to end, and on a creased or blurred scan they
 *  wander a little (up to `wide` apart). Two lines that run side by side over the same stretch are two lines, however
 *  close (more than `fine` apart, for most of the shorter one's length): a tick box just under a table's row line. Returns each level's place, sorted,
 *  and for every line the level it belongs to. */
function levelsOf(lines: { pos: number; a: number; b: number }[], wide: number, fine: number): { at: number[]; of: number[] } {
  // First the pieces that are plainly one line: no more than `fine` apart.
  const order = lines.map((_, i) => i).sort((i, j) => lines[i].pos - lines[j].pos);
  interface G { sum: number; len: number; members: number[] }
  const tight: G[] = [];
  for (const i of order) {
    const l = lines[i], len = Math.max(1, l.b - l.a), last = tight[tight.length - 1];
    if (last && l.pos - last.sum / last.len <= fine) { last.sum += l.pos * len; last.len += len; last.members.push(i); }
    else tight.push({ sum: l.pos * len, len, members: [i] });
  }
  // Then, longest first, each joins the nearest longer line within `wide` that it does not run beside. (A stray
  // piece of a table's row line belongs to that row line, not to the top of the tick box just under it.)
  const beside = (g: G, f: G) => g.members.some((m) => f.members.some((k) => Math.abs(lines[m].pos - lines[k].pos) > fine
    && Math.min(lines[m].b, lines[k].b) - Math.max(lines[m].a, lines[k].a) > Math.min(lines[m].b - lines[m].a, lines[k].b - lines[k].a) * 0.6));
  const groups: G[] = [];
  for (const g of [...tight].sort((x, y) => y.len - x.len)) {
    const at = g.sum / g.len;
    let best: G | null = null;
    for (const f of groups) {
      const d = Math.abs(f.sum / f.len - at);
      if (d <= wide && (!best || d < Math.abs(best.sum / best.len - at)) && !beside(g, f)) best = f;
    }
    if (best) { best.sum += g.sum; best.len += g.len; best.members.push(...g.members); } else groups.push({ sum: g.sum, len: g.len, members: [...g.members] });
  }
  const sorted = groups.map((G) => ({ at: G.sum / G.len, members: G.members })).sort((a, b) => a.at - b.at);
  const of = new Array<number>(lines.length);
  sorted.forEach((G, g) => { for (const m of G.members) of[m] = g; });
  return { at: sorted.map((G) => G.at), of };
}
/** Joined stretches of a line, each [from, to], sorted. */
function union(parts: [number, number][], join: number): [number, number][] {
  parts.sort((a, b) => a[0] - b[0]);
  const out: [number, number][] = [];
  for (const p of parts) {
    const l = out[out.length - 1];
    if (l && p[0] <= l[1] + join) l[1] = Math.max(l[1], p[1]); else out.push([p[0], p[1]]);
  }
  return out;
}
/** Is the stretch from a to b drawn? Most of it must be (a faint or broken line still counts), and it must reach
 *  both ends: a line to write on that stops short of the cell's sides does not cut the cell in two. (Nearly all of
 *  it drawn counts whatever its ends: a letter's tail touching a border hides a little of it.) */
function drawn(parts: [number, number][], a: number, b: number, tol: number): 0 | 1 | 2 {
  let covered = 0, lo = Infinity, hi = -Infinity;
  for (const [p0, p1] of parts) {
    if (p1 < a - tol || p0 > b + tol) continue;
    const s = Math.max(a, p0), e = Math.min(b, p1);
    if (e > s) covered += e - s;
    lo = Math.min(lo, p0); hi = Math.max(hi, p1);
  }
  const end = Math.min(tol, (b - a) * 0.2);
  if ((lo <= a + end && hi >= b - end && covered >= (b - a) * 0.6) || covered >= (b - a) * 0.92) return 2;
  return covered >= (b - a) * 0.25 ? 1 : 0; // part of a line: see the table's outer edge in gridCells
}

/** Every closed cell the lines make: table cells (each row and column, and cells spanning several), framed boxes and
 *  small squares. tol: how far apart two lines may be and still be the same line; snap: how far short of a crossing
 *  line an end may stop and still meet it (a faded or rounded corner). */
export function gridCells(hIn: HL[], vIn: VL[], tol = 2.5, snap = tol + 1.5, fine = tol): Box[] {
  let h = hIn.filter((l) => !l.pale).map((l) => ({ ...l })), v = vIn.map((l) => ({ ...l }));
  // A page of hatching or a drawing has thousands of short lines: the shortest go first until the grid is workable.
  for (let min = 12; cluster(h.map((l) => l.y), tol).length * cluster(v.map((l) => l.x), tol).length > 1_500_000 && min < 400; min *= 2) {
    h = h.filter((l) => l.x1 - l.x0 >= min); v = v.filter((l) => l.y1 - l.y0 >= min);
  }
  if (h.length < 2 || v.length < 2) return [];
  // Ends that stop just short of a crossing line are brought up to it.
  const hx = h.map((l) => [l.x0, l.x1] as const), vy = v.map((l) => [l.y0, l.y1] as const);
  // (A short line reaches less far: the strokes of a big round letter do not close up into a square.)
  h.forEach((l, i) => {
    const reach = Math.min(snap, (hx[i][1] - hx[i][0]) * 0.2);
    for (let k = 0; k < v.length; k++) {
      const u = v[k];
      if (l.y < vy[k][0] - reach || l.y > vy[k][1] + reach) continue;
      if (u.x < hx[i][0] && hx[i][0] - u.x <= reach) l.x0 = Math.min(l.x0, u.x);
      if (u.x > hx[i][1] && u.x - hx[i][1] <= reach) l.x1 = Math.max(l.x1, u.x);
    }
  });
  v.forEach((l, i) => {
    const reach = Math.min(snap, (vy[i][1] - vy[i][0]) * 0.2);
    for (let k = 0; k < h.length; k++) {
      const u = h[k];
      if (l.x < hx[k][0] - reach || l.x > hx[k][1] + reach) continue;
      if (u.y < vy[i][0] && vy[i][0] - u.y <= reach) l.y0 = Math.min(l.y0, u.y);
      if (u.y > vy[i][1] && u.y - vy[i][1] <= reach) l.y1 = Math.max(l.y1, u.y);
    }
  });
  const lx = levelsOf(v.map((l) => ({ pos: l.x, a: l.y0, b: l.y1 })), tol, fine), ly = levelsOf(h.map((l) => ({ pos: l.y, a: l.x0, b: l.x1 })), tol, fine);
  const xs = lx.at, ys = ly.at;
  const nx = xs.length - 1, ny = ys.length - 1;
  if (nx < 1 || ny < 1) return [];
  const rows: [number, number][][] = ys.map(() => []), cols: [number, number][][] = xs.map(() => []);
  h.forEach((l, i) => rows[ly.of[i]].push([l.x0, l.x1]));
  v.forEach((l, i) => cols[lx.of[i]].push([l.y0, l.y1]));
  const rowParts = rows.map((p) => union(p, tol)), colParts = cols.map((p) => union(p, tol));
  // The little squares of the grid, joined wherever no line parts them; node nx*ny is the open page outside.
  const parent = new Int32Array(nx * ny + 1).map((_, i) => i);
  const find = (i: number): number => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
  const join = (a: number, b: number) => { a = find(a); b = find(b); if (a !== b) parent[Math.max(a, b)] = Math.min(a, b); };
  const OUT = nx * ny;
  // Part of a line (a quarter of the stretch or more, but not all of it) is weighed last: it closes a cell on the
  // table's outer edge, where a border faded towards a corner would otherwise leave the cell open to the page; inside
  // a cell it is a line to write on, and parts nothing.
  const part: [number, number][] = [];
  for (let j = 0; j <= ny; j++) for (let i = 0; i < nx; i++) {
    const d = drawn(rowParts[j], xs[i], xs[i + 1], tol);
    if (d === 2) continue;
    const below = j > 0 ? (j - 1) * nx + i : OUT, above = j < ny ? j * nx + i : OUT;
    if (d === 1) part.push([below, above]); else join(below, above);
  }
  for (let i = 0; i <= nx; i++) for (let j = 0; j < ny; j++) {
    const d = drawn(colParts[i], ys[j], ys[j + 1], tol);
    if (d === 2) continue;
    const left = i > 0 ? j * nx + i - 1 : OUT, right = i < nx ? j * nx + i : OUT;
    if (d === 1) part.push([left, right]); else join(left, right);
  }
  for (const [a, b] of part) if (find(a) !== find(OUT) && find(b) !== find(OUT)) join(a, b);
  const outside = find(OUT);
  const regions = new Map<number, { i0: number; i1: number; j0: number; j1: number; area: number; n: number }>();
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    const r = find(j * nx + i);
    if (r === outside) continue;
    const a = (xs[i + 1] - xs[i]) * (ys[j + 1] - ys[j]);
    const g = regions.get(r);
    if (g) { g.i0 = Math.min(g.i0, i); g.i1 = Math.max(g.i1, i); g.j0 = Math.min(g.j0, j); g.j1 = Math.max(g.j1, j); g.area += a; g.n++; }
    else regions.set(r, { i0: i, i1: i, j0: j, j1: j, area: a, n: 1 });
  }
  const out: Box[] = [];
  const push = (i0: number, i1: number, j0: number, j1: number) => {
    const w = xs[i1 + 1] - xs[i0], hh = ys[j1 + 1] - ys[j0];
    if (w >= 4 && hh >= 4) out.push({ x: xs[i0], y: ys[j0], w, h: hh }); // less: the sliver between a double rule
  };
  for (const [r, g] of regions) {
    const w = xs[g.i1 + 1] - xs[g.i0], hh = ys[g.j1 + 1] - ys[g.j0];
    if (g.area >= w * hh * 0.97) { push(g.i0, g.i1, g.j0, g.j1); continue; }
    // Not a plain rectangle. A frame with something closed inside it is not a cell to write in; but a cell with a
    // corner taken out of it (an address box whose label strip runs on over the date boxes beside it) is: its
    // largest plain rectangle, when that is most of it.
    const ni = g.i1 - g.i0 + 1, nj = g.j1 - g.j0 + 1;
    if (ni * nj > 4000) continue;
    const inR = (i: number, j: number) => find(j * nx + i) === r;
    let best = 0, bi0 = 0, bi1 = 0, bj0 = 0, bj1 = 0;
    for (let j0 = g.j0; j0 <= g.j1; j0++) for (let i0 = g.i0; i0 <= g.i1; i0++) {
      if (!inR(i0, j0)) continue;
      let maxI = g.i1;
      for (let j1 = j0; j1 <= g.j1 && inR(i0, j1); j1++) {
        let i1 = i0;
        while (i1 < maxI && inR(i1 + 1, j1)) i1++;
        maxI = i1;
        const a = (xs[maxI + 1] - xs[i0]) * (ys[j1 + 1] - ys[j0]);
        if (a > best) { best = a; bi0 = i0; bi1 = maxI; bj0 = j0; bj1 = j1; }
      }
    }
    if (best >= g.area * 0.6 && g.area >= w * hh * 0.6) push(bi0, bi1, bj0, bj1);
  }
  // A cell with upright lines standing on one of its edges, most of the way across it, is a row of cells open at
  // one end (date boxes under a label strip that runs over all of them): it is cut at those lines.
  // Each piece is as tall as the taller of the lines on its two sides: the strip beyond them is not part of it.
  const cut: Box[] = [];
  for (const c of out) {
    const at: { x: number; y0: number; y1: number }[] = [];
    for (const l of v) {
      if (l.x <= c.x + 4 || l.x >= c.x + c.w - 4 || l.y1 - l.y0 < 20) continue;
      const in0 = Math.max(l.y0, c.y), in1 = Math.min(l.y1, c.y + c.h);
      if (in1 - in0 < c.h * 0.5 || in1 - in0 < 20) continue;
      if (l.y0 > c.y + snap && l.y1 < c.y + c.h - snap) continue;
      const same = at.find((o) => Math.abs(o.x - l.x) <= tol);
      if (same) { same.y0 = Math.min(same.y0, in0); same.y1 = Math.max(same.y1, in1); } else at.push({ x: l.x, y0: in0, y1: in1 });
    }
    // (One of them at least well over half: the single stroke between two letter spaces is not a wall.)
    if (!at.some((o) => o.y1 - o.y0 >= c.h * 0.6)) { cut.push(c); continue; }
    at.sort((p, q) => p.x - q.x);
    for (let i = 0; i <= at.length; i++) {
      const sides = [at[i - 1], at[i]].filter(Boolean), y0 = Math.min(...sides.map((o) => o.y0)), y1 = Math.max(...sides.map((o) => o.y1));
      const x0 = i ? at[i - 1].x : c.x, x1 = i < at.length ? at[i].x : c.x + c.w;
      cut.push({ x: x0, y: y0, w: x1 - x0, h: y1 - y0 });
    }
  }
  return cut.sort((a, b) => b.y - a.y || a.x - b.x);
}

// ---------- Rows of little boxes for letters ----------
/** Small squares standing on their own (tick boxes), each found from its own four sides: two short sides facing
 *  each other, and a line of any length along each of the other two (a tick box may sit on a table's row line).
 *  Each square is placed by its own lines, not by lines elsewhere on the page that happen to be nearly level with
 *  them. min, max: the least and greatest side; e: how far a side may be out. */
export function squaresOf(h: HL[], v: VL[], min: number, max: number, e: number): Box[] {
  const out: Box[] = [];
  const add = (b: Box) => { if (!out.some((o) => Math.abs(o.x - b.x) <= e && Math.abs(o.y - b.y) <= e && Math.abs(o.w - b.w) <= e && Math.abs(o.h - b.h) <= e)) out.push(b); };
  const squarish = (a: number, b: number) => Math.min(a, b) >= min && Math.max(a, b) <= max && Math.abs(a - b) <= Math.max(e, Math.max(a, b) * 0.35);
  const pairs = <T>(ls: T[], pos: (l: T) => number, a: (l: T) => number, b: (l: T) => number, fn: (l: T, r: T) => void) => {
    const short = ls.filter((l) => b(l) - a(l) >= min - e && b(l) - a(l) <= max + 2 * e).sort((p, q) => pos(p) - pos(q));
    for (let i = 0; i < short.length; i++) for (let k = i + 1; k < short.length && pos(short[k]) - pos(short[i]) <= max; k++) {
      const l = short[i], r = short[k];
      if (pos(r) - pos(l) >= min && Math.abs(a(l) - a(r)) <= e && Math.abs(b(l) - b(r)) <= e) fn(l, r);
    }
  };
  const hAt = (y: number, x0: number, x1: number) => h.find((l) => Math.abs(l.y - y) <= e && l.x0 <= x0 + e && l.x1 >= x1 - e);
  const vAt = (x: number, y0: number, y1: number) => v.find((l) => Math.abs(l.x - x) <= e && l.y0 <= y0 + e && l.y1 >= y1 - e);
  pairs(v, (l) => l.x, (l) => l.y0, (l) => l.y1, (l, r) => {
    const y0 = (l.y0 + r.y0) / 2, y1 = (l.y1 + r.y1) / 2, a = hAt(y0, l.x, r.x), b = hAt(y1, l.x, r.x);
    if (a && b && squarish(r.x - l.x, b.y - a.y)) add({ x: l.x, y: a.y, w: r.x - l.x, h: b.y - a.y });
  });
  pairs(h, (l) => l.y, (l) => l.x0, (l) => l.x1, (l, r) => {
    const x0 = (l.x0 + r.x0) / 2, x1 = (l.x1 + r.x1) / 2, a = vAt(x0, l.y, r.y), b = vAt(x1, l.y, r.y);
    if (a && b && squarish(b.x - a.x, r.y - l.y)) add({ x: a.x, y: l.y, w: b.x - a.x, h: r.y - l.y });
  });
  return out;
}

/** Combs: a line with short strokes standing on it at even steps, one space per letter or digit (a postal code, an
 *  account number, a date as YYYY MM DD). Each comb is one answer, not one per space. Returns the combs' boxes and the
 *  strokes that make them. Lines in any one unit, y up or down alike (`up`: +1 when y grows upward, as on a page). */
export function combsOf(h: HL[], v: VL[], unit = 1, up: 1 | -1 = 1): { boxes: Box[]; ticks: VL[] } {
  const short = v.filter((l) => l.y1 - l.y0 >= 2.5 * unit && l.y1 - l.y0 <= 14 * unit);
  const rows = new Map<HL, VL[]>();
  for (const t of short) {
    const foot = up > 0 ? t.y0 : t.y1;
    // (The line is a ruled one, solid from end to end: the feet of a row of letters with their stems are not a comb.)
    const base = h.find((l) => Math.abs(l.y - foot) <= 1.5 * unit && t.x >= l.x0 - unit && t.x <= l.x1 + unit && l.x1 - l.x0 >= 20 * unit && (l.q ?? 1) >= 0.9 && !l.pale);
    if (base) rows.set(base, [...(rows.get(base) ?? []), t]);
  }
  const boxes: Box[] = [], ticks: VL[] = [];
  for (const [base, all] of rows) {
    const ts = all.sort((a, b) => a.x - b.x).filter((t, i, arr) => !i || t.x - arr[i - 1].x > 2 * unit);
    // Runs of strokes at an even step (a wider gap starts a new comb: "123456789 RP 0001").
    let run: VL[] = [];
    const flush = () => {
      if (run.length >= 3) {
        const steps = run.slice(1).map((t, i) => t.x - run[i].x).sort((a, b) => a - b), pitch = steps[steps.length >> 1];
        const tall = run.map((t) => t.y1 - t.y0).sort((a, b) => a - b)[run.length >> 1];
        const x0 = Math.max(base.x0, run[0].x - pitch * 1.15), x1 = Math.min(base.x1, run[run.length - 1].x + pitch * 1.15);
        const hh = Math.min(16 * unit, Math.max(10 * unit, tall * 2.2));
        boxes.push({ x: x0, y: up > 0 ? base.y : base.y - hh, w: x1 - x0, h: hh });
        ticks.push(...run);
      }
      run = [];
    };
    for (const t of ts) {
      if (run.length) {
        const step = t.x - run[run.length - 1].x, first = run.length > 1 ? run[1].x - run[0].x : step;
        if (step < 6.5 * unit || step > 32 * unit || step > first * 1.35 || step < first / 1.35) flush();
      }
      run.push(t);
    }
    flush();
  }
  return { boxes, ticks };
}
