// The same tag rule the server uses, so pickers can show positions as you click.
// 1. tags given; 2. combined tags whose parts are all held (repeated); 3. parts of held combined tags.
// Parts added in step 3 never make new combinations.
import type { TagInfo } from './types';

export function effectiveIds(tags: TagInfo[], given: number[]): Set<number> {
  const out = new Set(given);
  const combos = tags.filter((t) => t.kind === 'combined' && t.components.length > 1);
  const derive = () => {
    for (let grew = true; grew; ) {
      grew = false;
      for (const c of combos) if (!out.has(c.id) && c.components.every((x) => out.has(x))) { out.add(c.id); grew = true; }
    }
  };
  derive();
  // Anyone with an aircraft, seat or position holds the Pilot job (server: lib/tags.ts effectiveTags, step 2b).
  const pilot = tags.find((t) => t.kind === 'independent' && t.category === 'Job' && t.name.toLowerCase() === 'pilot');
  const flying = (t: TagInfo) => t.category === 'Aircraft' || t.category === 'Seat' || (t.kind === 'combined' && t.category === 'Position');
  if (pilot && !out.has(pilot.id) && tags.some((t) => out.has(t.id) && flying(t))) { out.add(pilot.id); derive(); }
  const byId = new Map(tags.map((t) => [t.id, t]));
  const seen = new Set<number>();
  const add = (id: number) => { if (seen.has(id)) return; seen.add(id); for (const c of byId.get(id)?.components ?? []) { out.add(c); add(c); } };
  [...out].forEach(add);
  return out;
}

/** "BE20 Captain (from BE20 + Captain)" or "C208B Captain (set directly)". */
export function positionsText(tags: TagInfo[], given: number[]): string[] {
  const eff = effectiveIds(tags, given);
  const name = (id: number) => tags.find((t) => t.id === id)?.name ?? '?';
  return tags.filter((t) => t.kind === 'combined' && eff.has(t.id)).map((t) =>
    given.includes(t.id) ? `${t.name} (set directly)` : `${t.name} (from ${t.components.map(name).join(' + ')})`);
}

export const categoryOrder = (c: string | null) => ['Job', 'Aircraft', 'Seat', 'Avionics', 'Position', 'Department', 'Qualification', 'Base'].indexOf(c ?? '') + 1 || 99;

// Jobs (Pilot, Medic, Flight Operations, Ramp Attendant, Flight Follower, Mechanic...): independent tags in the Job
// category. Anyone with a position (BE20 Captain) is a pilot whether or not they were given the Pilot tag.
export const isPilotJob = (name: string) => name.toLowerCase() === 'pilot';
/** The jobs, Pilot first, then A to Z. */
export const jobTags = (tags: TagInfo[]) => tags.filter((t) => t.kind === 'independent' && t.category === 'Job')
  .sort((a, b) => +isPilotJob(b.name) - +isPilotJob(a.name) || a.name.localeCompare(b.name));
/** "Mechanics", "Ramp Attendants". A job named for its work, not the person (HR, Safety, Flight Operations), stays as it is. */
export const plural = (name: string) => (/(pilot|medic|attendant|follower|mechanic|csr|agent|engineer|dispatcher|officer|manager|coordinator|clerk|captain|instructor)$/i.test(name) ? `${name}s` : name);
export function jobsOf(p: { effectiveTags: string[]; positions: string[] }, jobs: string[]): string[] {
  const held = jobs.filter((j) => p.effectiveTags.some((t) => t.toLowerCase() === j.toLowerCase()));
  const pilot = jobs.find(isPilotJob);
  if (pilot && p.positions.length && !held.includes(pilot)) held.unshift(pilot);
  return held;
}
