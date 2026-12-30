// Made-up Required reading for the demo and the beta (lib/reading.ts): a short bulletin some pilots have signed and
// two are overdue on (set to remind only, so the demo pilots' other statuses stay as they were), a new SOP amendment for one aircraft, and a reference manual. Every page says SAMPLE at the foot.
import { renderMemo } from '../lib/memo.js';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import type { DB } from '../db/db.js';
import { today as todayFn } from '../rules/dates.js';
import { encryptBuffer, sha256 } from '../security/crypto.js';
import { grayPng } from '../lib/png.js';
import { addDays, saveFile, statementFor, sync } from '../lib/reading.js';

/** A pen squiggle that stands in for a signature drawn on the demo, a little different for each person. */
function squiggle(n: number): Buffer {
  const w = 480; const h = 150; const g = new Uint8Array(w * h).fill(255);
  for (let t = 0; t <= 1; t += 0.0004) {
    const x = 60 + t * 340 + 26 * Math.sin(t * (30 + n * 3)); const y = 78 + (1 - t * 0.6) * 42 * Math.sin(t * (24 + n * 2) + n);
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) if (dx * dx + dy * dy <= 5) g[Math.round(y + dy) * w + Math.round(x + dx)] = 24;
  }
  return grayPng(g, w, h);
}

async function samplePdf(title: string, sections: [string, string][], pages: number): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const f = await doc.embedFont(StandardFonts.Helvetica);
  const b = await doc.embedFont(StandardFonts.HelveticaBold);
  for (let n = 1; n <= pages; n++) {
    const p = doc.addPage([612, 792]);
    p.drawText('Missinippi Airways', { x: 54, y: 740, size: 11, font: b, color: rgb(0.1, 0.2, 0.4) });
    p.drawText(title, { x: 250, y: 740, size: 9, font: f, color: rgb(0.35, 0.35, 0.4) });
    p.drawLine({ start: { x: 54, y: 730 }, end: { x: 558, y: 730 }, thickness: 0.8, color: rgb(0.1, 0.2, 0.4) });
    const [h, body] = sections[(n - 1) % sections.length];
    p.drawText(`${n}. ${h}`, { x: 54, y: 690, size: 18, font: b });
    let y = 655;
    for (const para of body.split('\n')) {
      const words = para.split(' '); let line = '';
      for (const w of words) {
        const t = line ? `${line} ${w}` : w;
        if (f.widthOfTextAtSize(t, 12) > 500) { p.drawText(line, { x: 54, y, size: 12, font: f }); y -= 18; line = w; } else line = t;
      }
      if (line) { p.drawText(line, { x: 54, y, size: 12, font: f }); y -= 18; }
      y -= 10;
    }
    p.drawText('SAMPLE - made-up content for the demo', { x: 54, y: 56, size: 9, font: b, color: rgb(0.75, 0.2, 0.2) });
    p.drawText(`Missinippi Airways · company use only`, { x: 54, y: 40, size: 9, font: f, color: rgb(0.45, 0.45, 0.5) });
    p.drawText(`Page ${n} of ${pages}`, { x: 500, y: 40, size: 9, font: f, color: rgb(0.45, 0.45, 0.5) });
  }
  return Buffer.from(await doc.save());
}

const DEICE: [string, string][] = [
  ['Purpose', 'This bulletin sets out how aircraft are de-iced before the first flight of the day during the winter season.\nIt replaces the instructions in last year\'s bulletin.'],
  ['Before the first flight of the day', 'When frost, ice or snow is on any critical surface, the aircraft must be de-iced before take-off. A clean wing is the captain\'s responsibility.\nWalk around the aircraft with a flashlight. Check both wings, the tail and the propellers by touch where safe.'],
  ['Holdover times', 'The times in this sample are examples for the demo only. If the holdover time runs out before take-off, return for another application. Never take off on a guess.'],
  ['When no fluid is available', 'At strips with no de-icing fluid, use wing covers overnight and brooms or ropes to clear loose snow. If frost stays on the wing, the flight waits.'],
];
const SOP: [string, string][] = [
  ['Stabilized approach criteria', 'By 1,000 feet above the runway in cloud, or 500 feet in visual conditions, the aircraft must be on the correct track and glide path, in the landing configuration, at the target speed.'],
  ['Go-around', 'If any criterion is not met, go around. Nobody is criticized for a go-around.'],
];
const MANUAL: [string, string][] = [
  ['Aircraft general', 'This sample manual stands in for a type training manual. Its pages show how a reference manual reads in the app: open any time, nothing to sign.'],
  ['Systems', 'Electrical, fuel, hydraulic and pressurization systems are described in this chapter of the real manual.'],
  ['Limitations', 'Refer to the approved flight manual for all limitations.'],
];

/** Adds the demo's Required reading. Returns how many documents were added (none if there is already some). */
export async function addSampleReading(db: DB, key: Buffer, o: { today?: string } = {}) {
  if ((db.prepare('SELECT COUNT(*) n FROM reading_docs').get() as { n: number }).n) return { documents: 0 };
  const admin = (db.prepare("SELECT id FROM users WHERE email = 'admin@demo.local'").get() as { id: number } | undefined)?.id;
  if (!admin) return { documents: 0 };
  const today = o.today ?? todayFn();
  const at = (d: string, hhmm = '09:00') => `${d}T${hhmm}:00.000Z`;
  const tagId = (name: string) => (db.prepare('SELECT id FROM tags WHERE name = ?').get(name) as { id: number } | undefined)?.id;
  const add = async (o: { title: string; kind: 'sign' | 'reference'; audience: object; sections: [string, string][]; pages: number; rev: string; note: string | null; publishedOn: string; dueDays?: number; notCurrent?: boolean; category: string; memo?: { to: string; from: string; body: string } }) => {
    const pdf = o.memo ? (await renderMemo({ title: o.title, rev: o.rev, to: o.memo.to, from: o.memo.from, date: o.publishedOn, body: o.memo.body, company: 'Missinippi Airways' })).pdf : await samplePdf(o.title, o.sections, o.pages);
    const sha = saveFile(db, key, { pdf, pages: o.memo ? 1 : o.pages, filename: `${o.title}.pdf`, by: admin });
    const id = Number(db.prepare(`INSERT INTO reading_docs (title, kind, audience, due_days, remind_before, remind_every, tell_chief, not_current, status, created_by, created_at, updated_at, category)
      VALUES (?,?,?,?, '[7,2]', 3, 1, ?, 'published', ?, ?, ?, ?)`).run(o.title, o.kind, JSON.stringify(o.audience), o.dueDays ?? 14, o.notCurrent ? 1 : 0, admin, at(o.publishedOn), at(o.publishedOn), o.category).lastInsertRowid);
    const rev = Number(db.prepare('INSERT INTO reading_revisions (doc_id, rev, note, file_sha256, pages, resign, published_by, published_at, created_at, memo) VALUES (?,?,?,?,?,1,?,?,?,?)')
      .run(id, o.rev, o.note, sha, o.pages, admin, at(o.publishedOn), at(o.publishedOn), o.memo ? JSON.stringify(o.memo) : null).lastInsertRowid);
    return { id, rev };
  };
  const bulletin = await add({ title: 'Ops Bulletin 2026-14: Winter de-icing procedures', kind: 'sign', audience: { kind: 'roles', roles: ['pilot'], tags: [] }, sections: DEICE, pages: 4, rev: 'Rev 1', note: null, publishedOn: addDays(today, -16), category: 'Bulletin' });
  const be20 = tagId('BE20');
  const sop = await add({ title: 'SOP Amendment 7: stabilized approach criteria', kind: 'sign', audience: be20 ? { kind: 'tags', roles: [], tags: [be20] } : { kind: 'roles', roles: ['pilot'], tags: [] }, sections: SOP, pages: 2, rev: 'Rev 2', note: 'The 500 ft gate now applies to visual approaches too.', publishedOn: addDays(today, -2), category: 'SOP' });
  await add({ title: 'Sample Type Training Manual', kind: 'reference', audience: { kind: 'everyone', roles: [], tags: [] }, sections: MANUAL, pages: 6, rev: 'Rev 4', note: null, publishedOn: addDays(today, -40), category: 'Manual' });
  await add({ title: 'Memo: Hangar access over the holidays (SAMPLE)', kind: 'reference', audience: { kind: 'everyone', roles: [], tags: [] }, sections: [], pages: 1, rev: 'Rev 1', note: null, publishedOn: addDays(today, -5), category: 'Memo',
    memo: { to: 'All flight crew', from: 'Demo Admin, Operations', body: 'This is made-up sample content for the demo.\n\n# Hangar hours\n- The hangar is open **8 AM to 4 PM** from December 24 to January 2.\n- Sign the key log at dispatch for any visit outside those hours.\n\n# Questions\nCall dispatch, or reply to this memo in PTR.' } });
  // Everyone asked gets it on the day each was published.
  sync(db, addDays(today, -16));
  db.prepare('UPDATE reading_assignments SET assigned_at = ?, due_on = ? WHERE doc_id = ?').run(at(addDays(today, -16)), addDays(today, -2), bulletin.id);
  db.prepare('UPDATE reading_assignments SET assigned_at = ?, due_on = ? WHERE doc_id = ?').run(at(addDays(today, -2)), addDays(today, 12), sop.id);
  // Most pilots have read and signed the bulletin; one read half of it, one never opened it (both now overdue).
  const asked = db.prepare(`SELECT a.id, a.user_id, u.name FROM reading_assignments a JOIN users u ON u.id = a.user_id WHERE a.doc_id = ? ORDER BY u.email`).all(bulletin.id) as { id: number; user_id: number; name: string }[];
  const view = db.prepare('INSERT INTO reading_views (revision_id, user_id, page, at, seconds, device) VALUES (?,?,?,?,?,?)');
  asked.forEach((a, i) => {
    const day = addDays(today, -14 + (i % 8));
    const pages = i === asked.length - 1 ? 0 : i === asked.length - 2 ? 2 : 4;
    for (let p = 1; p <= pages; p++) view.run(bulletin.rev, a.user_id, p, at(day, `0${7 + (i % 3)}:${String(10 + p * 3).padStart(2, '0')}`), 20 + ((i * 7 + p * 11) % 50), i % 2 ? 'iPhone' : 'iPad');
    if (pages === 4) {
      db.prepare('UPDATE reading_assignments SET signed_at = ?, statement = ?, signature_enc = ?, signature_sha256 = ?, signed_device = ? WHERE id = ?')
        .run(at(day, `0${7 + (i % 3)}:30`), statementFor(a.name, 'Ops Bulletin 2026-14: Winter de-icing procedures', 'Rev 1'), encryptBuffer(key, squiggle(i)).toString('base64'), sha256(squiggle(i)), i % 2 ? 'iPhone' : 'iPad', a.id);
    }
  });
  return { documents: 4 };
}
