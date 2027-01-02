// Cirro-style tags.
//
//   independent tag   given to a pilot: BE20, C550, Captain, F/O, Garmin, Medevac, Right seat…
//   combined tag      made of other tags: "BE20 Captain" = BE20 + Captain
//
// A pilot's EFFECTIVE tags, which drive training assignment, fleet scope, currency and reminders:
//   1. the tags given to them directly;
//   2. every combined tag whose components are all among (1) or among combined tags already found in this step
//      (so combinations can be nested);
//   2b. the Pilot job, for anyone holding an aircraft, seat or position after (2), then (2) again (a combination made with Pilot).
//   3. the components of every combined tag in (1) or (2): someone given "C208B Captain" directly is also C208B
//      and Captain for items that target those tags.
// Step 3 never feeds back into step 2. That is what lets a pilot be given "C208B Captain" and "BE20 F/O"
// directly without the binder inventing "C208B F/O" and "BE20 Captain" from the loose parts.
import type { DB } from '../db/db.js';
import { AIRCRAFT_TAGS, SEAT_TAGS, POSITION_TAGS, EXTRA_TAGS, AVIONICS_TAGS } from './sections.js';

export interface TagRow { id: number; name: string; kind: 'independent' | 'combined'; category: string | null; color: string | null; fleet: string | null; single_pilot_pax: number }

export function loadTagGraph(db: DB) {
  const tags = new Map((db.prepare('SELECT * FROM tags').all() as TagRow[]).map((t) => [t.id, t]));
  const comps = new Map<number, number[]>();
  for (const r of db.prepare('SELECT tag_id, component_id FROM tag_components').all() as { tag_id: number; component_id: number }[]) {
    (comps.get(r.tag_id) ?? comps.set(r.tag_id, []).get(r.tag_id)!).push(r.component_id);
  }
  return { tags, comps };
}
export type TagGraph = ReturnType<typeof loadTagGraph>;

/** The Pilot job (category Job, named Pilot), if the install has it. */
export function pilotJobId(g: TagGraph): number | null {
  for (const t of g.tags.values()) if (t.kind === 'independent' && t.category === 'Job' && t.name.toLowerCase() === 'pilot') return t.id;
  return null;
}

/** The "any" tags an item really has for this person. An item every position needs ("All pilots") is a pilot item:
 *  a pilot who is not rated on any aircraft yet (the Pilot job and no position) still needs it (Taiyo, 18 Dec 2026),
 *  so the Pilot job counts as one of its "any" tags. */
export function pilotItemAny(g: TagGraph): (any: number[]) => number[] {
  const positions = [...g.tags.values()].filter((t) => t.kind === 'combined' && t.category === 'Position').map((t) => t.id);
  const pilot = pilotJobId(g);
  return (any) => (pilot != null && positions.length > 0 && !any.includes(pilot) && positions.every((p) => any.includes(p)) ? [...any, pilot] : any);
}

/** The jobs a person holds (Pilot, Medic...), from their effective tags. */
export function jobNamesOf(g: TagGraph, effective: Set<number>): string[] {
  return [...effective].map((id) => g.tags.get(id)).filter((t): t is TagRow => !!t && t.kind === 'independent' && t.category === 'Job').map((t) => t.name).sort();
}
/** A flying tag: an aircraft, a seat or a position (BE20, Captain, BE20 Captain). */
const flyingTag = (t: TagRow | undefined) => !!t && (t.category === 'Aircraft' || t.category === 'Seat' || (t.kind === 'combined' && t.category === 'Position'));
/** A pilot: holds an aircraft, seat or position, or the Pilot job. */
export function fliesOf(g: TagGraph, effective: Set<number>): boolean {
  const pilot = pilotJobId(g);
  return (pilot != null && effective.has(pilot)) || [...effective].some((id) => flyingTag(g.tags.get(id)));
}

export function effectiveTags(g: TagGraph, direct: Iterable<number>): Set<number> {
  const held = new Set(direct);
  // Step 2: derive combined tags to a fixed point.
  const derive = () => {
    for (let changed = true; changed; ) {
      changed = false;
      for (const [id, parts] of g.comps) {
        if (held.has(id) || parts.length === 0) continue;
        if (g.tags.get(id)?.kind === 'combined' && parts.every((p) => held.has(p))) { held.add(id); changed = true; }
      }
    }
  };
  derive();
  // Step 2b: anyone with an aircraft, seat or position (BE20 Captain) holds the Pilot job, so everything aimed at "Pilot" (required
  // reading, reminders, what the job requires, a combined tag such as Pilot + Ramp Attendant) reaches every pilot,
  // whether or not the job was given to them by hand.
  const pilot = pilotJobId(g);
  if (pilot != null && !held.has(pilot) && [...held].some((id) => flyingTag(g.tags.get(id)))) { held.add(pilot); derive(); }
  // Step 3: implied components (recursively), not used for derivation.
  const out = new Set(held);
  const stack = [...held];
  while (stack.length) {
    for (const c of g.comps.get(stack.pop()!) ?? []) if (!out.has(c)) { out.add(c); stack.push(c); }
  }
  return out;
}

export function directTagIds(db: DB, pilotId: number): number[] {
  return (db.prepare('SELECT tag_id FROM pilot_tags WHERE pilot_id = ?').all(pilotId) as { tag_id: number }[]).map((r) => r.tag_id);
}

/** The tags given to each pilot, for a screen that lists them all. */
export function directTagsByPilot(db: DB): Map<number, number[]> {
  const m = new Map<number, number[]>();
  for (const r of db.prepare('SELECT pilot_id, tag_id FROM pilot_tags ORDER BY pilot_id, tag_id').all() as { pilot_id: number; tag_id: number }[])
    (m.get(r.pilot_id) ?? m.set(r.pilot_id, []).get(r.pilot_id)!).push(r.tag_id);
  return m;
}

export function pilotEffectiveTags(db: DB, pilotId: number, g = loadTagGraph(db)) {
  return effectiveTags(g, directTagIds(db, pilotId));
}

/** Fleets a pilot flies: from aircraft tags among their effective tags, and from combined tags' components. */
export function fleetsOf(g: TagGraph, effective: Set<number>): Set<string> {
  const f = new Set<string>();
  for (const id of effective) { const t = g.tags.get(id); if (t?.fleet) f.add(t.fleet); }
  return f;
}

/** Positions (combined tags with a fleet, e.g. "BE20 Captain") a pilot holds. */
export function positionsOf(g: TagGraph, effective: Set<number>): TagRow[] {
  return [...effective].map((id) => g.tags.get(id)!).filter((t) => t && t.kind === 'combined' && (t.category === 'Position' || fleetOfCombined(g, t.id)));
}
export function fleetOfCombined(g: TagGraph, id: number): string | null {
  const t = g.tags.get(id);
  if (t?.fleet) return t.fleet;
  for (const c of g.comps.get(id) ?? []) { const f = fleetOfCombined(g, c); if (f) return f; }
  return null;
}

/** True if giving `component` to `tag` would make a loop (A made of B made of A). */
export function wouldCycle(g: TagGraph, tag: number, components: number[]): boolean {
  const seen = new Set<number>();
  const stack = [...components];
  while (stack.length) {
    const c = stack.pop()!;
    if (c === tag) return true;
    if (seen.has(c)) continue;
    seen.add(c);
    stack.push(...(g.comps.get(c) ?? []));
  }
  return false;
}

/** Why a pilot holds each effective tag, for the binder screen ("BE20 Captain: from BE20 + Captain"). */
export function tagSources(g: TagGraph, direct: number[]) {
  const eff = effectiveTags(g, direct);
  const d = new Set(direct);
  return [...eff].map((id) => {
    const t = g.tags.get(id)!;
    const how = d.has(id) ? 'given' : t.kind === 'combined' && (g.comps.get(id) ?? []).every((c) => eff.has(c)) && !impliedOnly(g, id, d) ? 'combined' : 'implied';
    return { ...t, how, components: (g.comps.get(id) ?? []).map((c) => g.tags.get(c)!.name) };
  }).sort((a, b) => a.name.localeCompare(b.name));
}
function impliedOnly(g: TagGraph, id: number, direct: Set<number>) {
  // A combined tag counts as "combined" only if derivation (step 2) produced it.
  const derived = effectiveTagsStep2(g, direct);
  return !derived.has(id);
}
function effectiveTagsStep2(g: TagGraph, direct: Set<number>) {
  const held = new Set(direct);
  for (let changed = true; changed; ) {
    changed = false;
    for (const [id, parts] of g.comps) if (!held.has(id) && parts.length && g.tags.get(id)?.kind === 'combined' && parts.every((p) => held.has(p))) { held.add(id); changed = true; }
  }
  return held;
}

/** Turns position names from a spreadsheet ("BE20 Captain") into what to give a pilot: the components when every
 *  position they hold shares one seat, otherwise the positions themselves (so nothing extra is combined). */
export function tagsForPositions(db: DB, positionNames: string[], extra: string[] = []): number[] {
  const g = loadTagGraph(db);
  const byName = new Map([...g.tags.values()].map((t) => [t.name.toLowerCase(), t]));
  const positions = positionNames.map((n) => byName.get(n.toLowerCase())).filter((t): t is TagRow => !!t);
  const out = new Set<number>();
  const parts = new Set<number>();
  for (const p of positions) for (const c of g.comps.get(p.id) ?? [p.id]) parts.add(c);
  // Would giving the loose parts derive exactly these positions and no others?
  const derived = effectiveTagsStep2(g, parts);
  const derivedPositions = [...derived].filter((id) => g.tags.get(id)?.kind === 'combined' && g.tags.get(id)?.category === 'Position');
  const wanted = new Set(positions.map((p) => p.id));
  if (derivedPositions.length === wanted.size && derivedPositions.every((id) => wanted.has(id))) parts.forEach((p) => out.add(p));
  else wanted.forEach((p) => out.add(p));
  for (const e of extra) { const t = byName.get(e.toLowerCase()); if (t) out.add(t.id); }
  return [...out];
}

/** The starting set: aircraft, seats, Medevac, Right seat, the Garmin and Pro Line add-ons, and the six positions
 *  they combine into. Safe to rerun. */
export function seedTags(db: DB) {
  const ins = db.prepare('INSERT OR IGNORE INTO tags (name, kind, category, fleet, color) VALUES (?, ?, ?, ?, ?)');
  const colours: Record<string, string> = { BE20: '#2f6fd6', C550: '#7a4fd0', C208B: '#1f9a6b' };
  const id = (n: string) => (db.prepare('SELECT id FROM tags WHERE name = ?').get(n) as { id: number }).id;
  db.transaction(() => {
    for (const a of AIRCRAFT_TAGS) ins.run(a.name, 'independent', 'Aircraft', a.fleet, colours[a.fleet]);
    for (const s of SEAT_TAGS) ins.run(s, 'independent', 'Seat', null, '#475467');
    ins.run(EXTRA_TAGS[0], 'independent', 'Department', null, '#d1453b');
    ins.run(EXTRA_TAGS[1], 'independent', 'Qualification', null, '#c08a1e');
    for (const a of AVIONICS_TAGS) ins.run(a, 'independent', 'Avionics', null, colours.C550);
    for (const p of POSITION_TAGS) {
      const fresh = ins.run(p.name, 'combined', 'Position', p.fleet, colours[p.fleet]).changes > 0;
      if (fresh) for (const c of [p.aircraft, p.seat]) db.prepare('INSERT OR IGNORE INTO tag_components (tag_id, component_id) VALUES (?, ?)').run(id(p.name), id(c));
      if (fresh && p.name === 'C208B Captain') db.prepare('UPDATE tags SET single_pilot_pax = 1 WHERE id = ?').run(id(p.name));
    }
  })();
}

/** The tags that make this pilot fly single-pilot with passengers (C208B Captain by default), for the medical rule. */
export function singlePilotTags(db: DB, pilotId: number, g = loadTagGraph(db)): string[] {
  return [...pilotEffectiveTags(db, pilotId, g)].map((id) => g.tags.get(id)!).filter((t) => t?.single_pilot_pax).map((t) => t.name);
}
