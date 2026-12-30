// Ready means every essential record is approved (Taiyo, 30 December 2026). A first record sent in and still waiting
// keeps the pilot at Can't fly, the same in the binders list, the pilot's binder and Crew currency.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { testApp, pdfBytes } from './helpers/app.js';
import { binderFor, currency } from '../src/lib/binder.js';

type T = Awaited<ReturnType<typeof testApp>>;
let t: T;
beforeEach(async () => { t = await testApp(); });
afterEach(async () => { await t.close(); });

const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);

async function setup(rule: 'document' | 'confirm' = 'document') {
  const med = t.addItem('Medical certificate', { section: '01', rule, any: ['BE20'], personal: true });
  t.db.prepare('UPDATE training_items SET essential = 1 WHERE id = ?').run(med);
  const p = t.addPilot('Pat Pilot', ['BE20']);
  t.db.prepare("INSERT INTO assignments (pilot_id, item_id, status, assigned_at) VALUES (?, ?, 'active', 'x')").run(p.pid, med);
  t.addUser('a@x.ca', 'admin');
  const admin = await t.login('a@x.ca');
  const pilot = await t.login(p.email);
  /** What each of the three places says is keeping them from flying. */
  const says = async () => {
    const row = ((await admin.get('/api/pilots')).body as any[]).find((x) => x.id === p.pid);
    const binder = (await admin.get(`/api/pilots/${p.pid}`)).body;
    const crew = ((await admin.get('/api/currency')).body as any[]).find((x) => x.pilotId === p.pid);
    return { list: row.cantFly, binder: binder.sections.flatMap((s: any) => s.items).filter((i: any) => i.blocks).map((i: any) => i.name), crew: crew.blockers };
  };
  const send = async (expiry: string) => {
    const r = await pilot.upload('/api/my/submit', pdfBytes(), 'medical.pdf', { itemId: String(med), documentExpiry: expiry });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body.recordId as number;
  };
  return { med, p, admin, says, send };
}
const clear = { list: [], binder: [], crew: [] };

describe('Ready waits for approval', () => {
  it('keeps a pilot at Can\'t fly while their first record waits, and Ready once it is approved', async () => {
    const s = await setup();
    expect(await s.says()).toEqual({ list: ['Medical certificate'], binder: ['Medical certificate'], crew: [{ item: 'Medical certificate', status: 'missing' }] });
    const id = await s.send(day(300));
    expect(await s.says()).toEqual({ list: ['Medical certificate, waiting for approval'], binder: ['Medical certificate'], crew: [{ item: 'Medical certificate', status: 'pending' }] });
    expect((await s.admin.post(`/api/records/${id}/decide`, { approve: true })).status).toBe(200);
    expect(await s.says()).toEqual(clear);
  });

  it('leaves them Ready while a renewal waits and the old record still counts', async () => {
    const s = await setup();
    await s.admin.post(`/api/records/${await s.send(day(20))}/decide`, { approve: true });
    await s.send(day(300));
    expect(await s.says()).toEqual(clear);
  });

  it('does not block an item before its "New from" date, sent in or not', async () => {
    const s = await setup();
    t.db.prepare('UPDATE training_items SET required_from = ? WHERE id = ?').run(day(40), s.med);
    expect(await s.says()).toEqual(clear);
    await s.send(day(300));
    expect(await s.says()).toEqual(clear);
    // From that date it does, if nobody has approved it by then.
    expect(currency(t.db, day(41)).find((c) => c.pilotId === s.p.pid)!.blockers).toEqual([{ item: 'Medical certificate', status: 'pending' }]);
  });

  it('does not start blocking an item that is only there to confirm', async () => {
    const s = await setup('confirm');
    expect(await s.says()).toEqual(clear);
    t.db.prepare("INSERT INTO records (pilot_id, item_id, completed_on, version, status, entered_by, created_at) VALUES (?, ?, ?, 1, 'pending', 1, 'x')").run(s.p.pid, s.med, day(-1));
    expect(binderFor(t.db, s.p.pid)[0].status).toBe('pending');
    expect(await s.says()).toEqual(clear);
  });
});
