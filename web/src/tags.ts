// The same tag rule the server uses, so pickers can show positions as you click.
// 1. tags given; 2. combined tags whose parts are all held (repeated); 3. parts of held combined tags.
// Parts added in step 3 never make new combinations.
import type { TagInfo } from './types';

export function effectiveIds(tags: TagInfo[], given: number[]): Set<number> {
  const out = new Set(given);
  const combos = tags.filter((t) => t.kind === 'combined' && t.components.length > 1);
  for (let grew = true; grew; ) {
    grew = false;
    for (const c of combos) if (!out.has(c.id) && c.components.every((x) => out.has(x))) { out.add(c.id); grew = true; }
  }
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

export const categoryOrder = (c: string | null) => ['Aircraft', 'Seat', 'Position', 'Department', 'Qualification', 'Base'].indexOf(c ?? '') + 1 || 99;
