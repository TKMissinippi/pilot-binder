// Suggested flights for a rotation (routes/rotations.ts), from Google Flights through SerpApi's google_flights engine
// (https://serpapi.com/google-flights-api). Search only: the office books through its travel agency. The API key is
// an admin's, kept encrypted in the settings table; each search is one of the plan's monthly searches (250 free), so
// a search runs only when someone taps for it and the answer is kept for six hours.
import type { DB } from '../db/db.js';
import { encryptText, decryptText } from '../security/crypto.js';
import { addDays } from './rotations.js';

export interface FlightOption {
  legs: { airline: string; flight: string; from: string; to: string; date: string; departs: string; arrives: string; arrivesDate: string }[];
  minutes: number | null; price: number | null; stops: number; fits: boolean;
}

const KEY_ROW = 'rotations.searchKey';
export function searchKeySet(db: DB) { return !!db.prepare('SELECT 1 FROM settings WHERE key = ?').get(KEY_ROW); }
export function setSearchKey(db: DB, key: Buffer, apiKey: string | null) {
  if (!apiKey) db.prepare('DELETE FROM settings WHERE key = ?').run(KEY_ROW);
  else db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(KEY_ROW, encryptText(key, apiKey));
  cache.clear();
}
function searchKey(db: DB, key: Buffer) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(KEY_ROW) as { value: string } | undefined;
  return row ? decryptText(key, row.value) : null;
}

/** Swapped for a fake in tests. */
let fetchFn: typeof fetch = (...a) => fetch(...a);
export const useSearchFetch = (f: typeof fetch) => { fetchFn = f; cache.clear(); };

const cache = new Map<string, { at: number; options: FlightOption[] }>();
const KEEP_MS = 6 * 3600_000;

export class SearchError extends Error {}

/** "2026-12-05 10:35" → ["2026-12-05", "10:35"]. */
const split = (t: string) => { const m = String(t ?? '').match(/(\d{4}-\d{2}-\d{2})\s+(\d{1,2}):(\d{2})/); return m ? [m[1], `${m[2].padStart(2, '0')}:${m[3]}`] : ['', '']; };

/** Flights from → to on a day. arriveBy: the latest landing (date and HH:MM) for a flight in; those that land later
 *  are left out. A flight home has no limit. Best first: fewest stops, then shortest, then cheapest. */
export async function searchFlights(db: DB, key: Buffer, q: { from: string; to: string; date: string; arriveBy?: { date: string; time: string }; keepAll?: boolean }): Promise<{ options: FlightOption[]; cached: boolean; searchedAt: string }> {
  const apiKey = searchKey(db, key);
  if (!apiKey) throw new SearchError('Flight suggestions are not set up. An admin adds the SerpApi key under Rotations, Settings.');
  const id = `${q.from}|${q.to}|${q.date}|${q.arriveBy?.date ?? ''}${q.arriveBy?.time ?? ''}|${q.keepAll ? 'all' : ''}`;
  const hit = cache.get(id);
  if (hit && Date.now() - hit.at < KEEP_MS) return { options: hit.options, cached: true, searchedAt: new Date(hit.at).toISOString() };
  const params = new URLSearchParams({ engine: 'google_flights', departure_id: q.from, arrival_id: q.to, outbound_date: q.date, type: '2', currency: 'CAD', hl: 'en', gl: 'ca', api_key: apiKey });
  // Land by the time on the same day: ask Google for arrivals up to that hour (it counts in whole hours).
  if (q.arriveBy && q.arriveBy.date === q.date) params.set('outbound_times', `0,23,0,${Math.max(0, Number(q.arriveBy.time.slice(0, 2)) - 1)}`);
  let res: Response;
  try { res = await fetchFn(`https://serpapi.com/search.json?${params}`, { signal: AbortSignal.timeout(30_000) }); }
  catch { throw new SearchError('Could not reach the flight search. Try again in a minute, or use Find flights.'); }
  const body = await res.json().catch(() => null) as any;
  if (!res.ok || body?.error) {
    const msg = String(body?.error ?? '');
    if (/hasn't returned any results/i.test(msg)) { cache.set(id, { at: Date.now(), options: [] }); return { options: [], cached: false, searchedAt: new Date().toISOString() }; }
    if (res.status === 401 || /invalid api key/i.test(msg)) throw new SearchError('The flight search key was refused. Check the SerpApi key under Rotations, Settings.');
    if (res.status === 429 || /run out of searches|limit/i.test(msg)) throw new SearchError("This month's flight searches are used up. Use Find flights until next month, or raise the SerpApi plan.");
    throw new SearchError('The flight search did not answer. Try again in a minute, or use Find flights.');
  }
  const all = [...(body.best_flights ?? []), ...(body.other_flights ?? [])] as any[];
  const options: FlightOption[] = [];
  const seen = new Set<string>();
  for (const o of all) {
    const legs = (o.flights ?? []).map((l: any) => {
      const [date, departs] = split(l.departure_airport?.time); const [arrivesDate, arrives] = split(l.arrival_airport?.time);
      return { airline: String(l.airline ?? ''), flight: String(l.flight_number ?? ''), from: String(l.departure_airport?.id ?? ''), to: String(l.arrival_airport?.id ?? ''), date, departs, arrives, arrivesDate };
    }).filter((l: FlightOption['legs'][number]) => l.date && l.arrivesDate);
    if (!legs.length) continue;
    const sig = legs.map((l: FlightOption['legs'][number]) => `${l.flight}${l.date}`).join('+');
    if (seen.has(sig)) continue;
    seen.add(sig);
    const last = legs[legs.length - 1];
    const fits = !q.arriveBy || last.arrivesDate < q.arriveBy.date || (last.arrivesDate === q.arriveBy.date && last.arrives <= q.arriveBy.time);
    options.push({ legs, minutes: typeof o.total_duration === 'number' ? o.total_duration : null, price: typeof o.price === 'number' ? o.price : null, stops: legs.length - 1, fits });
  }
  options.sort((a, b) => Number(b.fits) - Number(a.fits) || a.stops - b.stops || (a.minutes ?? 1e9) - (b.minutes ?? 1e9) || (a.price ?? 1e9) - (b.price ?? 1e9));
  const kept = options.filter((o) => o.fits).slice(0, q.keepAll ? 200 : 8);
  cache.set(id, { at: Date.now(), options: kept });
  return { options: kept, cached: false, searchedAt: new Date().toISOString() };
}

/** The day to search for a flight in: the day before the rotation starts. A flight home: the day after it ends. */
export const searchDay = (kind: 'in' | 'home', day: string) => addDays(day, kind === 'in' ? -1 : 1);

/** "ac292", "AC 0292" → "AC292": flight numbers compared the way people type them. */
export const flightKey = (f: string) => { const x = f.toUpperCase().replace(/\s+/g, ''); const m = x.match(/^([A-Z0-9]{2})([A-Z]?)0*(\d+)$/); return m ? `${m[1]}${m[2]}${m[3]}` : x; };

/**
 * Fills in a flight from its number: searches the day's flights from → to (one search, kept six hours) and finds the
 * one with that number. When it is the first of connecting flights to the destination, all of them come back, so
 * each leg is filled. Null when Google Flights doesn't list it (sold out, already flown, another day or airport).
 */
export async function lookupFlight(db: DB, key: Buffer, q: { flight: string; from: string; to: string; date: string }): Promise<FlightOption['legs'] | null> {
  const want = flightKey(q.flight);
  const { options } = await searchFlights(db, key, { from: q.from, to: q.to, date: q.date, keepAll: true });
  const direct = options.find((o) => o.legs.length === 1 && flightKey(o.legs[0].flight) === want);
  if (direct) return direct.legs;
  const first = options.filter((o) => flightKey(o.legs[0].flight) === want).sort((a, b) => a.stops - b.stops || (a.minutes ?? 1e9) - (b.minutes ?? 1e9))[0];
  if (first) return first.legs;
  for (const o of options) { const l = o.legs.find((x) => flightKey(x.flight) === want); if (l) return [l]; }
  return null;
}
