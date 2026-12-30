// Training the pilot is booked on (the office's training calendar), soonest first. Tap one for the details.
import { DateLeaf, daysUntil, fmt } from '../ui';
import { Chev } from '../icons';

export interface Booked {
  id: number; title: string; startsOn: string; endsOn: string | null; startTime: string | null; endTime: string | null;
  place: string | null; notes: string | null; trainer: { id: number; name: string } | null; items: { id: number; name: string }[]; mine: 'trainer' | 'trainee';
}

const time = (t: string | null) => { if (!t) return ''; const [h, m] = t.split(':').map(Number); return `${((h + 11) % 12) + 1}:${String(m).padStart(2, '0')} ${h < 12 ? 'am' : 'pm'}`; };
const hours = (b: Booked) => (b.startTime ? `${time(b.startTime)}${b.endTime ? ` to ${time(b.endTime)}` : ''}` : '');
export const when = (b: Booked) => `${fmt(b.startsOn)}${b.endsOn ? ` to ${fmt(b.endsOn)}` : ''}${b.startTime ? `, ${hours(b)}` : ''}`;
/** The next booking that covers this item. */
export const bookedFor = (list: Booked[], itemId: number) => list.find((b) => b.items.some((i) => i.id === itemId));
const soon = (d: string) => { const n = daysUntil(d); return n <= 0 ? 'Today' : n === 1 ? 'Tomorrow' : n <= 14 ? `In ${n} days` : null; };

export function BookedTraining({ list }: { list: Booked[] }) {
  if (!list.length) return null;
  return (
    <section className="group" data-testid="booked-training">
      <h2>Booked training</h2>
      <ul className="list">
        {list.map((b) => (
          <li key={b.id}>
            <details className="booked">
              <summary className="list-row">
                <DateLeaf d={b.startsOn} />
                <span className="grow">
                  <span className="row-title">{b.title}</span>
                  <span className="row-sub">{[b.endsOn ? `To ${fmt(b.endsOn)}` : '', hours(b)].filter(Boolean).join(', ') || fmt(b.startsOn)}</span>
                  {b.place && <span className="row-sub">{b.place}</span>}
                </span>
                {soon(b.startsOn) && <span className="badge t-info">{soon(b.startsOn)}</span>}
                <Chev />
              </summary>
              <dl className="booked-facts">
                {b.mine === 'trainer' ? <><dt>You are</dt><dd>The trainer</dd></> : <><dt>Trainer</dt><dd>{b.trainer?.name ?? 'Not set yet'}</dd></>}
                <dt>When</dt><dd>{when(b)}</dd>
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
