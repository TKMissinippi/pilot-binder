// Training the pilot is booked on (the office's training calendar), soonest first. Tap one for the details.
import { daysUntil, fmt } from '../ui';

export interface Booked {
  id: number; title: string; startsOn: string; endsOn: string | null; startTime: string | null; endTime: string | null;
  place: string | null; notes: string | null; trainer: { id: number; name: string } | null; items: { id: number; name: string }[]; mine: 'trainer' | 'trainee';
}

const time = (t: string | null) => { if (!t) return ''; const [h, m] = t.split(':').map(Number); return `${((h + 11) % 12) + 1}:${String(m).padStart(2, '0')} ${h < 12 ? 'am' : 'pm'}`; };
const when = (b: Booked) => `${fmt(b.startsOn)}${b.endsOn ? ` to ${fmt(b.endsOn)}` : ''}${b.startTime ? `, ${time(b.startTime)}${b.endTime ? ` to ${time(b.endTime)}` : ''}` : ''}`;
const soon = (d: string) => { const n = daysUntil(d); return n <= 0 ? 'Today' : n === 1 ? 'Tomorrow' : n <= 14 ? `In ${n} days` : null; };

export function BookedTraining({ list }: { list: Booked[] }) {
  if (!list.length) return null;
  return (
    <section className="group" data-testid="booked-training">
      <h2>Booked training <span className="muted">({list.length})</span></h2>
      <ul className="list">
        {list.map((b) => (
          <li key={b.id}>
            <details className="booked">
              <summary className="list-row">
                <span className="grow">
                  <span className="row-title">{b.title}</span>
                  <span className="row-sub">{when(b)}{b.place ? ` · ${b.place}` : ''}</span>
                </span>
                {soon(b.startsOn) && <span className="badge t-info">{soon(b.startsOn)}</span>}
                <span className="chev" aria-hidden="true">›</span>
              </summary>
              <dl className="booked-facts">
                {b.mine === 'trainer' ? <><dt>You are</dt><dd>The trainer</dd></> : <><dt>Trainer</dt><dd>{b.trainer?.name ?? 'Not set yet'}</dd></>}
                {b.place && <><dt>Where</dt><dd>{b.place}</dd></>}
                {b.items.length > 0 && <><dt>Covers</dt><dd>{b.items.map((i) => i.name).join(', ')}</dd></>}
                {b.notes && <><dt>Notes</dt><dd style={{ whiteSpace: 'pre-wrap' }}>{b.notes}</dd></>}
              </dl>
            </details>
          </li>
        ))}
      </ul>
    </section>
  );
}
