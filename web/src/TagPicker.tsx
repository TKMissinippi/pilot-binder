import type { TagInfo } from './types';
import { categoryOrder, effectiveIds, positionsText } from './tags';

/** Pick a pilot's tags: independent tags by category, and positions set directly for mixed-seat pilots. */
export function TagPicker({ tags, value, onChange, hide = [], flying = true }: {
  tags: TagInfo[]; value: number[]; onChange: (ids: number[]) => void;
  /** Categories picked elsewhere (Job, on Onboard staff). */ hide?: string[];
  /** false: someone who doesn't fly, so no aircraft, seats or positions. */ flying?: boolean;
}) {
  const eff = effectiveIds(tags, value);
  const hidden = new Set([...hide, ...(flying ? [] : ['Aircraft', 'Seat', 'Avionics'])]);
  const toggle = (id: number) => onChange(value.includes(id) ? value.filter((x) => x !== id) : [...value, id]);
  const indep = tags.filter((t) => t.kind === 'independent' && !hidden.has(t.category ?? ''));
  const cats = [...new Set(indep.map((t) => t.category ?? 'Other'))].sort((a, b) => categoryOrder(a) - categoryOrder(b) || a.localeCompare(b));
  const combos = flying ? tags.filter((t) => t.kind === 'combined' && t.category === 'Position') : [];
  const pos = positionsText(tags, value);
  return (
    <div className="col" style={{ gap: 10 }}>
      {cats.map((c) => (
        <div key={c} className="col" style={{ gap: 6 }}>
          <span className="tiny muted" style={{ fontWeight: 600 }}>{c}</span>
          <div className="chips">
            {indep.filter((t) => (t.category ?? 'Other') === c).map((t) => (
              <button type="button" key={t.id} className={`chip ${value.includes(t.id) ? 'on' : eff.has(t.id) ? 'implied' : ''}`} aria-pressed={value.includes(t.id)} onClick={() => toggle(t.id)}>{t.name}</button>
            ))}
          </div>
        </div>
      ))}
      {combos.length > 0 && (
        <details open={combos.some((t) => value.includes(t.id))}>
          <summary className="small" style={{ cursor: 'pointer' }}>Set a position directly</summary>
          <div className="chips" style={{ marginTop: 8 }}>
            {combos.map((t) => (
              <button type="button" key={t.id} className={`chip ${value.includes(t.id) ? 'on' : eff.has(t.id) ? 'implied' : ''}`} aria-pressed={value.includes(t.id)} onClick={() => toggle(t.id)}
                title={eff.has(t.id) && !value.includes(t.id) ? 'Already comes from the tags above' : undefined}>{t.name}</button>
            ))}
          </div>
        </details>
      )}
      {flying && <div className="small"><b>Positions:</b> {pos.length ? pos.join(', ') : <span className="muted">none yet. Pick an aircraft and a seat.</span>}</div>}
    </div>
  );
}
