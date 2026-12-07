// The go-live checklist (Admin tools > Go-live checklist): what must be true before real pilot records go in, each
// item checked live where the app can see it, or recorded by a named person where it is work done outside the app
// (a restore drill, the penetration test, the tests on staging). Plain words: it is read by Flight Ops, not only IT.
import type { DB } from '../db/db.js';
import type { Config } from '../config.js';
import { getSettings } from './settings.js';
import { backupHealth, getJson } from './backupRun.js';
import { nowIso } from '../db/db.js';

export type Status = 'done' | 'todo' | 'due' | 'na';
export type Kind = 'auto' | 'record' | 'key';
export interface Recorded { at: string; by: string; byId: number; note?: string; date?: string; hours?: number; company?: string; fixed?: boolean }
export interface KeyCopies { where: string; people: string; at: string; by: string; byId?: number; fingerprint: string; second?: { at: string; by: string; byId: number } }
export interface Item {
  id: string; group: Group; label: string; why: string; status: Status; detail: string;
  kind: Kind; who: 'it' | 'office'; steps?: string[]; askIt?: string; record?: Recorded | null;
}
export const GROUPS = ['Before real pilot records', 'Try on staging, on real phones'] as const;
type Group = (typeof GROUPS)[number];

const YEAR = 366 * 86_400_000;
const day = (iso: string) => new Date(iso).toLocaleDateString('en-CA', { month: 'short', day: 'numeric', year: 'numeric' });

/** The things done outside the app, recorded here by whoever did them. */
export const RECORDED = ['drill', 'pentest', 'stage-sharepoint', 'stage-microsoft', 'stage-guest', 'stage-signing', 'stage-email', 'stage-camera', 'stage-push', 'stage-installer'] as const;
export type RecordedId = (typeof RECORDED)[number];
export const recordOf = (db: DB, id: string) => getJson<Recorded>(db, `golive.${id}`) ?? null;
export function saveRecord(db: DB, id: RecordedId, r: Omit<Recorded, 'at'>) {
  db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(`golive.${id}`, JSON.stringify({ ...r, at: nowIso() }));
}
export const clearRecord = (db: DB, id: RecordedId) => db.prepare('DELETE FROM settings WHERE key = ?').run(`golive.${id}`);

/** The master key copies: confirmed by one person, then checked by a second, different person, within a year, for this key. */
export function keyCopiesState(c: KeyCopies | undefined, fingerprint: string, now = Date.now()): { status: Status; detail: string } {
  if (!c) return { status: 'todo', detail: 'Nobody has confirmed where the two copies of the master key are kept.' };
  if (c.fingerprint !== fingerprint) return { status: 'todo', detail: 'The master key has changed since its copies were confirmed. Store the new key and confirm again.' };
  if (now - Date.parse(c.at) > YEAR) return { status: 'due', detail: `Last checked ${day(c.at)}, over a year ago. Check both copies again.` };
  if (!c.second) return { status: 'todo', detail: `${c.by} confirmed the copies on ${day(c.at)}. A second person still has to check them.` };
  return { status: 'done', detail: `${c.by} confirmed the copies on ${day(c.at)} and ${c.second.by} checked them on ${day(c.second.at)}: ${c.where}.` };
}

export function goLiveItems(db: DB, cfg: Pick<Config, 'offsite' | 'beta' | 'authModes' | 'signDoor'>, o: { scanOn: boolean; mailOn: boolean; fingerprint: string }): Item[] {
  const s = getSettings(db);
  const out: Item[] = [];
  const add = (i: Item) => out.push(i);
  const msOnly = !cfg.authModes.includes('local');

  // ---- Before real pilot records ----
  add({
    id: 'two-step', group: GROUPS[0], kind: 'auto', who: 'office', label: 'Two-step sign-in for staff',
    why: 'A stolen password alone must not open every pilot\'s medical and passport.',
    ...(msOnly ? { status: 'done', detail: 'Everyone signs in with their company Microsoft account, which asks for its own second step.' }
      : s.twoStepStaff ? { status: 'done', detail: 'On: admins, chief pilots, training captains and auditors use an authenticator app code as well as their password.' }
        : { status: 'todo', detail: 'Off. Staff sign in with a password only.' }),
  });
  const bh = backupHealth(db, cfg);
  const offProblems = bh.problems.filter((p) => p.code.startsWith('offsite'));
  add({
    id: 'offsite', group: GROUPS[0], kind: 'auto', who: 'it', label: 'A copy of the backups away from this server',
    why: 'If the server is lost (fire, theft, ransomware), the backups on it are lost with it.',
    status: !cfg.offsite.length ? 'todo' : offProblems.length ? 'due' : 'done',
    detail: !cfg.offsite.length ? 'Not set up: every backup stays on this server.' : offProblems.length ? offProblems.map((p) => p.message).join(' ') : 'Set up, and the last copy was checked.',
    askIt: 'Please set up the off-site copy of the Pilot Binder backups: run the setup again on the server (Start menu, "Pilot Binder setup"), step "Backups", and add a network share (ideally append-only) or a SharePoint folder. Then run .\\pb.cmd offsite --full and check it says GOOD. Details: docs\\DISASTER-RECOVERY.md, "Setting up the off-site copy".',
  });
  add({
    id: 'virus-scan', group: GROUPS[0], kind: 'auto', who: 'it', label: 'Virus scan of uploaded documents',
    why: 'Pilots send files from their own phones and computers. Each one should be scanned before staff open it.',
    status: o.scanOn ? 'done' : 'todo', detail: o.scanOn ? 'On: every upload is scanned on the server before it is accepted.' : 'Off: uploads are not scanned.',
    askIt: 'Please turn on the virus scan of Pilot Binder uploads: run the setup again on the server (Start menu, "Pilot Binder setup"), step "Outside access", choose Microsoft Defender and press "Test the scanner as the service".',
  });
  const key = keyCopiesState(getJson<KeyCopies>(db, 'key.copies'), o.fingerprint);
  add({
    id: 'key-copies', group: GROUPS[0], kind: 'key', who: 'office', label: 'Master key copies, checked by two people',
    why: 'One key unlocks the data and every backup. Lose it and no backup can be read; one person alone must not be the only one who knows where it is.',
    ...key,
    steps: [
      'IT copies the key file (config\\master.key) into the company password vault, in an entry two named people can open, and makes a second sealed copy (printed or USB) kept in the safe or another building.',
      'One person checks a copy on the server. Open PowerShell as administrator (right-click it, "Run as administrator"), go to the install\'s app\\deploy\\windows folder (usually cd C:\\PilotBinder\\app\\deploy\\windows, or D:\\PilotBinder\\... if it was installed on D:), and run .\\pb.cmd key-check --key-file <the copy>. The copy can be master.key or the file setup downloaded, as it is. It shows a short fingerprint, never the key, and it must match the one shown here.',
      'That person records where the copies are and who can open them (below).',
      'A second, different person (an admin or the chief pilot) looks at the copies too, and presses "I am the second person: I checked them".',
    ],
  });
  const drill = recordOf(db, 'drill');
  add({
    id: 'drill', group: GROUPS[0], kind: 'record', who: 'it', label: 'Restore drill on a spare computer',
    why: 'A backup only counts once someone has brought it back on another machine. Do it once before go-live, then once a year.',
    record: drill,
    status: !drill ? 'todo' : Date.now() - Date.parse(drill.date ?? drill.at) > YEAR ? 'due' : 'done',
    detail: !drill ? 'Not done yet.' : `Done ${day(drill.date ?? drill.at)} by ${drill.by}${drill.hours ? `, in ${drill.hours} hours` : ''}${drill.note ? `: ${drill.note}` : '.'}${Date.now() - Date.parse(drill.date ?? drill.at) > YEAR ? ' Over a year ago: do it again.' : ''}`,
    steps: [
      'Take a spare PC or a test virtual machine that is not the binder server. Do not use the live server.',
      'Install Pilot Binder on it from the installer (docs\\INSTALL.md), and put the master key from the vault in its config folder as master.key. Using the vault copy proves the stored key works.',
      'Pull the newest off-site backup: .\\pb.cmd offsite --pull E:\\Restore (it checks the download with a trial restore).',
      'Restore it: .\\pb.cmd restore --from E:\\Restore --stamp <the stamp it printed> --yes, then start the service.',
      'Sign in on that PC, open two pilots\' binders and open one document. Write down how long it all took (the target is one working day).',
      'Switch the spare PC off and wipe it: it now holds real records. Then record the drill below.',
    ],
  });
  const pen = recordOf(db, 'pentest');
  add({
    id: 'pentest', group: GROUPS[0], kind: 'record', who: 'it', label: 'Outside security test (penetration test)',
    why: 'An independent company tries to break in, the way an attacker would, before real records are at stake. The signing address is the only door open without a login, so it is in scope.',
    record: pen,
    status: !pen ? 'todo' : pen.fixed === false ? 'due' : 'done',
    detail: !pen ? 'Not done yet. Give the testers the scope document (button below).' : `Done ${day(pen.date ?? pen.at)}${pen.company ? ` by ${pen.company}` : ''}, recorded by ${pen.by}. ${pen.fixed === false ? 'Serious findings are still open: fix them and record the test again.' : 'Serious findings fixed.'}${pen.note ? ` ${pen.note}` : ''}`,
  });
  add({
    id: 'signing-address', group: GROUPS[0], kind: 'auto', who: 'it', label: 'Signing links work for outside examiners',
    why: 'An examiner from outside the company has no company Microsoft account, so their emailed link needs its own address.',
    status: !o.mailOn ? 'na' : cfg.signDoor ? 'done' : 'todo',
    detail: !o.mailOn ? 'Email is not set up, so outside examiners sign in person on a staff tablet.' : cfg.signDoor ? `Set up: links use ${cfg.signDoor.url}. Server health tests it; try one from a phone below.` : 'No signing address: an emailed link stops at Microsoft sign-in. Signing in person on a staff tablet still works.',
    askIt: 'Please set up the Pilot Binder signing address for outside examiners: run the setup again on the server (Start menu, "Pilot Binder setup"), step "Outside access", fill in the signing address, and publish it in Entra as a second application with Passthrough pre-authentication (docs\\INSTALL.md, D2).',
  });

  // ---- Things that can only be tried for real, on staging and real phones ----
  const stage = (id: RecordedId, label: string, how: string) => {
    const r = recordOf(db, id);
    add({ id, group: GROUPS[1], kind: 'record', who: 'office', label, why: how, record: r, status: r ? 'done' : 'todo', detail: r ? `Tried ${day(r.date ?? r.at)} by ${r.by}${r.note ? `: ${r.note}` : '.'}` : 'Not tried yet.' });
  };
  stage('stage-sharepoint', 'Documents reach SharePoint', 'Add a record with a PDF on a test pilot. Within 5 minutes it shows in the SharePoint site, in that pilot\'s folder and the right section.');
  stage('stage-microsoft', 'Microsoft sign-in from outside', 'On a phone on mobile data (Wi-Fi off), open the binder\'s address, sign in with a company account, and land on the binder.');
  stage('stage-guest', 'An inspector signs in as a guest', 'Invite a test outside email as a guest in Entra and as an auditor in Users and access. From a phone on mobile data, they sign in with the emailed Microsoft code and can open binders but change nothing.');
  stage('stage-signing', 'An outside examiner signs from an emailed link', 'Invite an outside email to sign a test check form. On a phone on mobile data, open the link, enter the emailed code and sign.');
  stage('stage-email', 'Reminder and invitation emails arrive', 'Invite a test user and send the day\'s reminders. The emails arrive (check the junk folder too) and read well.');
  stage('stage-camera', 'Scanning with a real phone camera', 'A test pilot scans a document with an iPhone and with an Android phone, sends it, and it reads clearly in the approval queue.');
  stage('stage-push', 'Phone notifications', 'A test pilot turns on notifications in the phone app; approve one of their records and the notification arrives.');
  stage('stage-installer', 'The Windows installer on the real server', 'Install, then install the next version over it (an upgrade), and check Server health is green after each.');
  return out;
}

export function goLiveSummary(items: Item[]) {
  const counted = items.filter((i) => i.status !== 'na');
  const done = counted.filter((i) => i.status === 'done').length;
  const before = counted.filter((i) => i.group === GROUPS[0]);
  return { done, total: counted.length, readyForRealRecords: before.every((i) => i.status === 'done') && counted.every((i) => i.status === 'done') };
}
