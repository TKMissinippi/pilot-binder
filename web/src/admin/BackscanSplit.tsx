// Splitting a scanned stack of paper into documents by hand, with no separator sheets: scroll through the pages at
// a size you can read, and tap "New document starts here" at the first page of each one. As soon as a document is
// cut out, what was read on its pages says what it looks like and which binder section it would go in. Nothing is
// saved until Done, and nothing is filed here: each document is still checked and filed one by one afterwards.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api';
import { openPdf } from '../pdf';
import { fmt, useAction } from '../ui';
import type { Section } from '../types';

export interface SplitPage {
  n: number; kind: 'pilot' | 'section' | 'break' | 'blank' | 'content'; words: number; confidence?: number | null; thumb: boolean;
  pos: number; sheet?: number; side?: 'front' | 'back'; separator_back?: boolean;
}
export interface SplitPart { pages: number[]; state: 'proposed' | 'filed' | 'skipped'; pilot_id: number | null; section_id: number | null }
interface DateHit { date: string; line: string }
interface Sug { preview: string; item: { id: number; name: string; sure: boolean } | null; sectionId: number | null; otherSection: boolean; pilot: { id: number; name: string } | null; expiry: DateHit | null; issued: DateHit | null }
interface Doc { pages: number[]; pilotId: number | null; sectionId: number | null }
type Cut = { cuts: Set<number>; out: Set<number> };

const COLOURS = ['#2457C5', '#0E9384', '#B54708', '#7A3FD1', '#C11574', '#3B7C0F'];
const SIZES = { small: 380, medium: 600, large: 860 } as const;
type Size = keyof typeof SIZES;
const HARD_TO_READ = 55;
const keyOf = (d: Doc) => `${d.pilotId ?? ''}|${d.sectionId ?? ''}|${d.pages.join(',')}`;
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

// Only a few large pages are fetched and drawn at once, so a long scan stays quick to scroll.
let slots = 3;
const waiting: (() => void)[] = [];
const take = () => new Promise<void>((ok) => { if (slots > 0) { slots--; ok(); } else waiting.push(ok); });
const give = () => { const next = waiting.shift(); if (next) next(); else slots++; };

/** One scanned page, large enough to read. Drawn when it comes near the screen and let go when it is far away; the
 *  small picture made when the scan was read stands in until then. */
function BigPage({ batchId, page, width }: { batchId: number; page: SplitPage; width: number }) {
  const box = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [near, setNear] = useState(false);
  const [state, setState] = useState<'waiting' | 'ready' | 'error'>('waiting');
  const [ratio, setRatio] = useState(8.5 / 11);
  useEffect(() => {
    const io = new IntersectionObserver((es) => setNear(es[es.length - 1].isIntersecting), { rootMargin: '1400px 0px' });
    io.observe(box.current!);
    return () => io.disconnect();
  }, []);
  useEffect(() => {
    const c = canvas.current!;
    if (!near) { c.width = 0; c.height = 0; setState('waiting'); return; }
    let live = true;
    let held = false;
    let task: { cancel: () => void; promise: Promise<void> } | null = null;
    (async () => {
      await take(); held = true;
      if (!live) return;
      const pdf = await openPdf(`/api/backscan/${batchId}/pages/${page.n}/pdf`);
      try {
        const p = await pdf.getPage(1);
        if (!live) return;
        const base = p.getViewport({ scale: 1 });
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const vp = p.getViewport({ scale: (Math.min(width, box.current!.clientWidth || width) / base.width) * dpr });
        c.width = Math.floor(vp.width); c.height = Math.floor(vp.height);
        setRatio(base.width / base.height);
        task = p.render({ canvas: c, viewport: vp } as any);
        await task!.promise;
        if (live) setState('ready');
      } finally { void pdf.loadingTask.destroy(); }
    })().catch((e) => { if (live && e?.name !== 'RenderingCancelledException') setState('error'); }).finally(() => { if (held) give(); });
    return () => { live = false; task?.cancel(); };
  }, [near, width, batchId, page.n]);
  return (
    <div ref={box} className="bsplit-paper" style={{ aspectRatio: String(ratio) }} data-state={state}>
      {page.thumb && state !== 'ready' && <img className="bsplit-standin" src={`/api/backscan/${batchId}/pages/${page.n}/thumb`} alt="" loading="lazy"
        onLoad={(e) => { const im = e.currentTarget; if (im.naturalWidth && im.naturalHeight) setRatio(im.naturalWidth / im.naturalHeight); }} />}
      <canvas ref={canvas} role="img" aria-label={`Page ${page.pos}`} style={{ visibility: state === 'ready' ? 'visible' : 'hidden' }} />
      {state === 'error' && <div className="bsplit-paper-note">This page could not be shown large. The small picture is all there is.</div>}
    </div>
  );
}

export function BackscanSplit(props: {
  batch: { id: number; filename: string; pilot_id: number | null; pilot: string | null };
  pages: SplitPage[]; parts: SplitPart[]; sections: Section[];
  onSaved: (msg: string) => void; onCancel: () => void;
}) {
  const { batch, sections } = props;
  const { busy, err, run } = useAction();
  // The pages there are to split: in the order of the paper, without separator sheets and what is already filed.
  const usable = useMemo(() => {
    const done = new Set(props.parts.filter((p) => p.state !== 'proposed').flatMap((p) => p.pages));
    return props.pages.filter((p) => (p.kind === 'content' || p.kind === 'blank') && !done.has(p.n)).sort((a, b) => a.pos - b.pos);
  }, [props.pages, props.parts]);
  // Each page keeps the pilot and section it already had (from a separator sheet, or chosen by hand).
  const metaOf = useMemo(() => {
    const m = new Map<number, { pilotId: number | null; sectionId: number | null }>();
    for (const p of props.parts) if (p.state === 'proposed') for (const n of p.pages) m.set(n, { pilotId: p.pilot_id, sectionId: p.section_id });
    return m;
  }, [props.parts]);
  const start = useMemo<Cut>(() => {
    const proposed = props.parts.filter((p) => p.state === 'proposed');
    const inDoc = new Set(proposed.flatMap((p) => p.pages));
    return { cuts: new Set(proposed.map((p) => p.pages[0])), out: new Set(usable.filter((p) => !inDoc.has(p.n)).map((p) => p.n)) };
  }, [props.parts, usable]);
  const [cut, setCut] = useState<Cut>(start);
  const [past, setPast] = useState<Cut[]>([]);
  const [size, setSize] = useState<Size>(() => (window.innerWidth < 900 ? 'small' : 'medium'));
  const [at, setAt] = useState<number | null>(usable[0]?.n ?? null); // the page being looked at
  const change = (next: Cut) => { setPast((p) => [...p.slice(-49), cut]); setCut(next); };
  const undo = () => setPast((p) => { if (!p.length) return p; setCut(p[p.length - 1]); return p.slice(0, -1); });

  // The documents as cut: a new one starts at each marked page (a mark on a left-out page moves to the next page).
  const { docs, docOf, starts } = useMemo(() => {
    const docs: Doc[] = [];
    const docOf = new Map<number, number>();
    const starts = new Set<number>();
    let pending = false;
    for (const p of usable) {
      if (cut.cuts.has(p.n)) pending = true;
      if (cut.out.has(p.n)) continue;
      if (!docs.length || pending) { const m = metaOf.get(p.n); docs.push({ pages: [], pilotId: m?.pilotId ?? batch.pilot_id, sectionId: m?.sectionId ?? null }); starts.add(p.n); }
      pending = false;
      docs[docs.length - 1].pages.push(p.n);
      docOf.set(p.n, docs.length - 1);
    }
    return { docs, docOf, starts };
  }, [usable, cut, metaOf, batch.pilot_id]);

  const toggleCut = (n: number) => {
    const cuts = new Set(cut.cuts);
    if (starts.has(n)) {
      // Joining: the mark may sit on this page or on left-out pages just before it.
      cuts.delete(n);
      for (let i = usable.findIndex((p) => p.n === n) - 1; i >= 0 && cut.out.has(usable[i].n); i--) cuts.delete(usable[i].n);
    } else cuts.add(n);
    change({ cuts, out: cut.out });
  };
  const toggleOut = (n: number) => { const out = new Set(cut.out); if (out.has(n)) out.delete(n); else out.add(n); change({ cuts: cut.cuts, out }); };

  // Where a new document seems to start, from what was read: offered on the page, and all at once at the top.
  const [hints, setHints] = useState<Map<number, string>>(() => new Map());
  useEffect(() => {
    let live = true;
    api.get<{ starts: { n: number; why: string }[] }>(`/backscan/${batch.id}/starts`).then((r) => { if (live) setHints(new Map(r.starts.map((x) => [x.n, x.why]))); }, () => {});
    return () => { live = false; };
  }, [batch.id]);
  const open = usable.filter((p) => hints.has(p.n) && !cut.out.has(p.n) && !starts.has(p.n));
  const useAll = () => change({ cuts: new Set([...cut.cuts, ...open.map((p) => p.n)]), out: cut.out });

  // What each document looks like, asked for as soon as it is cut out (and remembered, so only new ones are asked).
  const [sug, setSug] = useState<Map<string, Sug>>(() => new Map());
  const asked = useRef(new Set<string>());
  useEffect(() => {
    const need = docs.filter((d) => !asked.current.has(keyOf(d)));
    if (!need.length) return;
    const t = setTimeout(async () => {
      need.forEach((d) => asked.current.add(keyOf(d)));
      try {
        const r = await api.post<{ parts: Sug[] }>(`/backscan/${batch.id}/suggest`, { parts: need.slice(0, 500) });
        setSug((m) => { const x = new Map(m); r.parts.forEach((s, i) => x.set(keyOf(need[i]), s)); return x; });
      } catch { need.forEach((d) => asked.current.delete(keyOf(d))); } // asked again at the next change
    }, 250);
    return () => clearTimeout(t);
  }, [docs, batch.id]);

  // The page being looked at: the one crossing a line a third of the way down the screen.
  const els = useRef(new Map<number, HTMLElement>());
  useEffect(() => {
    let raf = 0;
    const find = () => {
      raf = 0;
      const line = window.innerHeight * 0.35;
      let best: number | null = null;
      for (const p of usable) { const el = els.current.get(p.n); if (!el) continue; const r = el.getBoundingClientRect(); if (r.top <= line) best = p.n; if (r.bottom > line) { best ??= p.n; break; } }
      if (best != null) setAt(best);
    };
    const on = () => { raf ||= requestAnimationFrame(find); };
    window.addEventListener('scroll', on, { passive: true });
    return () => { window.removeEventListener('scroll', on); if (raf) cancelAnimationFrame(raf); };
  }, [usable]);
  const goTo = useCallback((n: number) => {
    const el = els.current.get(n);
    if (el) window.scrollTo({ top: window.scrollY + el.getBoundingClientRect().top - 150, behavior: 'smooth' });
    setAt(n);
  }, []);
  // Keys, for a long scan on a computer: S splits at the page being looked at, X leaves it out, J and K move.
  const keys = useRef({ toggleCut, toggleOut, undo, at, usable, cut, goTo });
  keys.current = { toggleCut, toggleOut, undo, at, usable, cut, goTo };
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && /^(INPUT|SELECT|TEXTAREA|BUTTON|A)$/.test(t.tagName) && !(t.tagName === 'BUTTON' && /^[sxjkz]$/i.test(e.key))) return;
      const k = keys.current;
      const key = e.key.toLowerCase();
      if ((e.ctrlKey || e.metaKey) && key === 'z') { e.preventDefault(); k.undo(); return; }
      if (e.ctrlKey || e.metaKey || e.altKey || k.at == null) return;
      const i = k.usable.findIndex((p) => p.n === k.at);
      const first = k.usable.find((p) => !k.cut.out.has(p.n))?.n;
      if (key === 's' && k.at !== first && !k.cut.out.has(k.at)) { e.preventDefault(); k.toggleCut(k.at); }
      else if (key === 'x') { e.preventDefault(); k.toggleOut(k.at); }
      else if (key === 'j' && i < k.usable.length - 1) { e.preventDefault(); k.goTo(k.usable[i + 1].n); }
      else if (key === 'k' && i > 0) { e.preventDefault(); k.goTo(k.usable[i - 1].n); }
    };
    window.addEventListener('keydown', on);
    return () => window.removeEventListener('keydown', on);
  }, []);

  // The list of documents follows the page being looked at.
  const rail = useRef<HTMLOListElement>(null);
  const atDoc = at != null ? docOf.get(at) : undefined;
  useEffect(() => { if (atDoc != null) rail.current?.children[atDoc]?.scrollIntoView({ block: 'nearest' }); }, [atDoc]);

  const sectionName = (id: number | null) => { const s = sections.find((x) => x.id === id); return s ? `${s.num} ${s.name}` : null; };
  /** Where a document would go, in words: the section of the item it looks like, a section sheet's, or one named on it. */
  const whereOf = (d: Doc) => {
    const s = sug.get(keyOf(d));
    if (!s) return { title: null as string | null, where: null as string | null, sure: false, known: false, s: null as Sug | null };
    const fixed = sectionName(d.sectionId);
    const where = fixed ?? (s.item && !s.otherSection ? sectionName(s.sectionId) : null) ?? (!s.item ? sectionName(s.sectionId) : null);
    return { title: s.item?.name ?? (s.preview ? `${s.preview.split(' ').slice(0, 5).join(' ')}…` : null), where, sure: !!fixed || !!s.item?.sure || (!s.item && s.sectionId != null), known: true, s };
  };
  const leftOut = usable.filter((p) => cut.out.has(p.n)).length;
  const changed = past.length > 0;

  async function save() {
    const ok = await run(() => api.put(`/backscan/${batch.id}/parts`, { parts: docs }));
    if (ok) props.onSaved(`Split into ${plural(docs.length, 'document')}. Check each one below, then file it.`);
  }
  function cancel() {
    if (changed && !confirm('Leave without saving this split? The scan stays as it was.')) return;
    props.onCancel();
  }

  if (!usable.length) return <section className="card"><p>There are no pages left to split in this scan.</p><button className="btn" onClick={props.onCancel}>Back</button></section>;
  const firstIn = usable.find((p) => !cut.out.has(p.n))?.n;
  return (
    <div className="bsplit" data-size={size}>
      <div className="bsplit-head">
        <div>
          <a className="small" href={`/backscan/${batch.id}`} onClick={(e) => { e.preventDefault(); cancel(); }}>‹ Back to the scan</a>
          <h1>Split into documents</h1>
          <div className="muted small">{batch.filename}{batch.pilot ? ` · ${batch.pilot}` : ''} · scroll through, and tap <b>New document starts here</b> at the first page of each one.</div>
        </div>
        <div className="seg" role="group" aria-label="Page size">
          {(Object.keys(SIZES) as Size[]).map((s) => <button key={s} type="button" aria-pressed={size === s} onClick={() => setSize(s)}>{s[0].toUpperCase() + s.slice(1)}</button>)}
        </div>
      </div>
      {err && <div className="flash err">{err}</div>}
      {open.length > 0 && (
        <div className="bsplit-hints" role="status">
          <div><b>PTR found {plural(open.length, 'more place')} where a new document seems to start.</b> <span className="muted">Split at all of them, then scroll through and fix any it got wrong.</span></div>
          <div className="row" style={{ gap: 8 }}>
            <button type="button" className="btn small" onClick={() => goTo(open[0].n)}>Show the first</button>
            <button type="button" className="btn primary small" onClick={useAll}>Split at {open.length === 1 ? 'it' : `all ${open.length}`}</button>
          </div>
        </div>
      )}
      <div className="bsplit-body">
        <div className="bsplit-pages" role="list" aria-label="Pages of the scan" style={{ maxWidth: SIZES[size] }}>
          {usable.map((p) => {
            const out = cut.out.has(p.n);
            const di = docOf.get(p.n);
            const colour = di != null ? COLOURS[di % COLOURS.length] : '#98A2B3';
            const starts_ = starts.has(p.n);
            const d = di != null ? docs[di] : null;
            const w = starts_ && d ? whereOf(d) : null;
            const hard = p.kind === 'content' && p.thumb && p.confidence != null && p.confidence < HARD_TO_READ;
            return (
              <div key={p.n} role="listitem" className="bsplit-item" ref={(el) => { if (el) els.current.set(p.n, el); else els.current.delete(p.n); }}>
                {!out && !starts_ && (
                  <button type="button" className={`bsplit-cut${hints.has(p.n) ? ' hint' : ''}`} onClick={() => toggleCut(p.n)} aria-label={`New document starts at page ${p.pos}`}>
                    <span className="bsplit-cut-line" />
                    <span className="bsplit-cut-pill"><Scissors /> {hints.has(p.n) ? <span>Looks like a new document. <span className="bsplit-why">{hints.get(p.n)}.</span> Tap to split here</span> : 'New document starts here'}</span>
                    <span className="bsplit-cut-line" />
                  </button>
                )}
                {!out && starts_ && d && (
                  <div className="bsplit-start" style={{ borderColor: colour }} aria-label={`Document ${di! + 1}`} role="group">
                    <span className="bsplit-num" style={{ background: colour }}>{di! + 1}</span>
                    <div className="bsplit-start-text">
                      <div className="bsplit-start-title">Document {di! + 1}{w?.title ? <>: <span>{w.title}</span></> : ''} <span className="muted small" style={{ fontWeight: 400 }}>· {plural(d.pages.length, 'page')}</span></div>
                      <Where w={w} />
                    </div>
                    {p.n !== firstIn && <button type="button" className="btn small" onClick={() => toggleCut(p.n)} aria-label={`Join document ${di! + 1} with the one above`}>Join with the one above</button>}
                  </div>
                )}
                {out ? (
                  <div className="bsplit-out">
                    {p.thumb ? <img src={`/api/backscan/${batch.id}/pages/${p.n}/thumb`} alt="" loading="lazy" /> : <span className="bsplit-out-none" />}
                    <span>Page {p.pos}{p.sheet ? ` (sheet ${p.sheet} ${p.side})` : ''} · <b>left out</b>{p.kind === 'blank' ? ': a blank back' : p.separator_back ? ': the back of a separator sheet' : ''}</span>
                    <button type="button" className="btn small" onClick={() => toggleOut(p.n)} aria-label={`Put page ${p.pos} back`}>Put back</button>
                  </div>
                ) : (
                  <figure className={`bsplit-page${at === p.n ? ' at' : ''}`} style={{ '--doc': colour } as React.CSSProperties} onClick={() => setAt(p.n)}>
                    <BigPage batchId={batch.id} page={p} width={SIZES[size]} />
                    <figcaption>
                      <span><b>Page {p.pos}</b>{p.sheet ? ` · sheet ${p.sheet} ${p.side}` : ''} · {d!.pages.indexOf(p.n) + 1} of {d!.pages.length} in document {di! + 1}
                        {hard && <span className="thumb-warn" style={{ marginLeft: 8 }} title="The text on this page could not be read clearly, so what it looks like may be wrong.">Hard to read</span>}</span>
                      <button type="button" className="btn small" onClick={() => toggleOut(p.n)} aria-label={`Leave out page ${p.pos}`}>Leave out</button>
                    </figcaption>
                  </figure>
                )}
              </div>
            );
          })}
          <div className="bsplit-end muted small">End of the scan.</div>
        </div>
        <aside className="bsplit-rail" aria-label="Documents so far">
          <h2>{plural(docs.length, 'document')}</h2>
          <div className="muted small">{plural(usable.length - leftOut, 'page')}{leftOut ? ` · ${leftOut} left out` : ''}</div>
          <ol ref={rail}>
            {docs.map((d, i) => {
              const w = whereOf(d);
              const first = usable.find((p) => p.n === d.pages[0])!;
              const last = usable.find((p) => p.n === d.pages[d.pages.length - 1])!;
              return (
                <li key={keyOf(d)}>
                  <button type="button" className={atDoc === i ? 'on' : ''} onClick={() => goTo(d.pages[0])}>
                    <span className="bsplit-num" style={{ background: COLOURS[i % COLOURS.length] }}>{i + 1}</span>
                    <span className="bsplit-rail-text">
                      <b>{w.title ?? (w.known ? 'Nothing could be read' : 'Reading…')}</b>
                      <span className="muted">{first.pos === last.pos ? `Page ${first.pos}` : `Pages ${first.pos} to ${last.pos}`}{w.s?.pilot ? ` · ${w.s.pilot.name}` : ''}</span>
                      <Where w={w} short />
                    </span>
                  </button>
                </li>
              );
            })}
          </ol>
          <div className="bsplit-keys tiny muted">Keys: <kbd>S</kbd> split at the page you are on · <kbd>X</kbd> leave it out · <kbd>J</kbd> <kbd>K</kbd> next, previous · <kbd>Ctrl</kbd>+<kbd>Z</kbd> undo</div>
        </aside>
      </div>
      <div className="bsplit-bar" role="region" aria-label="Save the split">
        <div className="bsplit-bar-count"><b>{plural(docs.length, 'document')}</b> <span className="muted">from {plural(usable.length - leftOut, 'page')}</span></div>
        <button type="button" className="btn" disabled={busy || !past.length} onClick={undo}>Undo</button>
        <button type="button" className="btn" disabled={busy} onClick={cancel}>Cancel</button>
        <button type="button" className="btn primary" disabled={busy || !docs.length} onClick={save}>Done: check and file {plural(docs.length, 'document')}</button>
      </div>
    </div>
  );
}

/** Where a document would go, from what was read on it. */
function Where({ w, short }: { w: { where: string | null; sure: boolean; known: boolean; s: Sug | null } | null; short?: boolean }) {
  if (!w || !w.known) return <span className="bsplit-where muted">Reading what it is…</span>;
  const s = w.s!;
  return (
    <span className="bsplit-where">
      {w.where
        ? <span className={`bsplit-goes${w.sure ? '' : ' guess'}`}>{w.sure ? 'Suggested' : 'A guess'}: section <b>{w.where}</b></span>
        : <span className="bsplit-goes none">{short ? 'No section suggested' : 'No section suggested: you choose it when filing'}</span>}
      {!short && s.pilot && <span className="muted"> · name on it: {s.pilot.name}</span>}
      {!short && s.expiry && <span className="muted"> · expiry {fmt(s.expiry.date)}</span>}
    </span>
  );
}

function Scissors() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="6" cy="6" r="3" /><circle cx="6" cy="18" r="3" /><path d="M20 4 8.12 15.88M14.47 14.48 20 20M8.12 8.12 12 12" />
    </svg>
  );
}
