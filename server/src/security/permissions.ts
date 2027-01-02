// Every request is checked here, on the server. The web app hides buttons a user can't use,
// but hiding is convenience only: this module is what actually enforces access.
import type { DB } from '../db/db.js';
import { loadTagGraph, pilotEffectiveTags, fleetsOf } from '../lib/tags.js';
import { suppliedByOf } from '../lib/binder.js';
import { levelReader } from './levels.js';
import { getSettings } from '../lib/settings.js';

export type Role = 'admin' | 'chief_pilot' | 'training_captain' | 'pilot' | 'auditor';
/** A person can hold several kinds of access at once (a line pilot who is also a training captain on two aircraft,
 *  a chief pilot who also trains). `roles` is everything they hold, `role` the highest of them, `fleets` the
 *  aircraft they are a training captain on. Anyone with a binder holds 'pilot' for that binder. */
export interface Actor { id: number; role: Role; roles: Role[]; fleets: string[]; pilotId: number | null; name: string; }

/** Highest first. An auditor is never combined with anything else (routes/admin/users.ts refuses it). */
export const ROLE_RANK: Role[] = ['admin', 'chief_pilot', 'auditor', 'training_captain', 'pilot'];
export const primaryRole = (roles: Role[]): Role => ROLE_RANK.find((r) => roles.includes(r)) ?? 'pilot';

export function makeActor(o: { id: number; name: string; roles: Role[]; fleets?: string[]; pilotId?: number | null }): Actor {
  const pilotId = o.pilotId ?? null;
  const held = new Set<Role>(o.roles);
  if (pilotId != null) held.add('pilot');
  const roles = ROLE_RANK.filter((r) => held.has(r));
  return { id: o.id, name: o.name, role: primaryRole(roles), roles, fleets: held.has('training_captain') ? [...new Set(o.fleets ?? [])] : [], pilotId };
}

/** Which of their roles decides what this person sees in one pilot's binder. It differs from `role` in one case:
 *  a training captain looking at their own binder sees it as its pilot does (their own medical, but not the
 *  scores and comments on their own checks), never as the training captain of their own records. */
export const hatFor = (a: Actor, pilotId: number | null | undefined): Role =>
  a.role === 'training_captain' && a.pilotId != null && a.pilotId === pilotId ? 'pilot' : a.role;

export type Action =
  | 'settings.manage' | 'users.manage' | 'tags.manage' | 'training.manage' | 'reminders.manage' | 'import.run' | 'backscan.run'
  | 'pilots.list' | 'pilots.onboard' | 'pilots.offboard' | 'pilots.editTags'
  | 'pilot.view' | 'pilot.viewProfile' | 'pilot.editProfile' | 'pilot.approveProfile'
  | 'record.view' | 'record.create' | 'record.approve' | 'record.override' | 'record.markNa'
  | 'document.view' | 'document.upload'
  | 'dashboard.view' | 'currency.view' | 'auditpack.export' | 'audit.view'
  | 'form.fill' | 'form.sign' | 'form.approve'
  // Required reading (lib/reading.ts): publish documents and manuals, and see who has read and signed them.
  | 'reading.manage' | 'reading.view'
  // Training calendar (lib/calendar.ts): see the calendar, and book or change training on it.
  | 'calendar.view' | 'calendar.edit'
  // Rotations (lib/rotations.ts): the pilots' schedule and the flights booked for it. Admins, and the chief pilot
  // unless Access levels says no. Pilots only read the published schedule (GET /my/schedule).
  | 'rotations.manage';

export interface Ctx { pilotId?: number; itemId?: number; record?: { entered_by: number; pilot_id: number }; }

const ADMIN_ONLY: Action[] = ['settings.manage', 'users.manage', 'tags.manage', 'training.manage', 'reminders.manage', 'import.run', 'backscan.run', 'pilots.onboard', 'pilots.offboard', 'pilots.editTags', 'record.override', 'record.markNa', 'audit.view', 'rotations.manage'];

export class Forbidden extends Error { statusCode = 403; }

export function makePolicy(db: DB) {

  const itemFleets = db.prepare(`SELECT DISTINCT t.fleet FROM item_any_tags it JOIN tags t ON t.id = it.tag_id WHERE it.item_id = ? AND t.fleet IS NOT NULL`);
  const itemInfo = db.prepare('SELECT personal FROM training_items WHERE id = ?');
  // What an admin has chosen on the Access levels page, for the rules that are a choice (security/levels.ts).
  const level = levelReader(db);

  const captainCoversPilot = (a: Actor, pilotId?: number) => {
    if (!a.fleets.length || pilotId == null) return false;
    const g = loadTagGraph(db);
    const flown = fleetsOf(g, pilotEffectiveTags(db, pilotId, g));
    return a.fleets.some((f) => flown.has(f));
  };
  const captainCoversItem = (a: Actor, itemId?: number) => {
    if (itemId == null) return false;
    const info = itemInfo.get(itemId) as { personal: number } | undefined;
    if (!info || info.personal) return false;                     // never medical or identity documents
    const fleets = (itemFleets.all(itemId) as { fleet: string }[]).map((r) => r.fleet);
    return fleets.length === 0 || fleets.some((f) => a.fleets.includes(f)); // general items (no fleet) or their own fleets
  };
  const own = (a: Actor, pilotId?: number) => a.pilotId != null && a.pilotId === pilotId;
  // Admin settings: "Pilots see only how current they are" (on unless an admin turns it off). Read on every check,
  // so turning it off or on applies at once.
  const settingsRow = db.prepare("SELECT value FROM settings WHERE key = 'app'");
  let seenSettings: string | null | undefined; let currencyOnlyOn = true;
  const pilotsCurrencyOnly = () => {
    const raw = (settingsRow.get() as { value: string } | undefined)?.value ?? null;
    if (raw !== seenSettings) { seenSettings = raw; currencyOnlyOn = getSettings(db).pilotsCurrencyOnly; }
    return currencyOnlyOn;
  };
  /** Whether this person sees this binder as its pilot under the currency-only rule: their own binder, seen as its
   *  pilot (a line pilot, or a training captain's own binder), with the setting on. They see each item's status
   *  and dates, and their own personal details; no documents, no record history or check forms. Staff
   *  looking at other people's binders, and an admin or chief pilot looking at their own, are not affected. */
  const currencyOnly = (a: Actor, pilotId: number | null | undefined): boolean =>
    pilotId != null && own(a, pilotId) && hatFor(a, pilotId) === 'pilot' && pilotsCurrencyOnly();

  /** Everything any one of their roles allows. Each role's own limits hold inside it, so holding more roles never
   *  loosens one: only a role set to allow it on the Access levels page approves what its holder entered (never a
   *  training captain or a pilot) or a record about its holder (admin access only), and the training captain role
   *  never opens a personal document, whoever holds it. */
  function can(a: Actor, action: Action, ctx: Ctx = {}): boolean {
    return a.roles.some((role) => canAs(role, a, action, ctx));
  }

  function canAs(role: Role, a: Actor, action: Action, ctx: Ctx): boolean {
    const approving = action === 'record.approve' || action === 'form.approve';
    // A record about themselves, or one they entered, needs someone else unless their access is set to approve
    // it (Access levels). Only admin access can be set to approve records about themselves.
    const aboutSelf = !!ctx.record && a.pilotId != null && ctx.record.pilot_id === a.pilotId;
    const ownEntry = !!ctx.record && ctx.record.entered_by === a.id;
    if (role === 'admin') {
      if (approving && ctx.record) return (!aboutSelf || level('admin', 'approveSelf') === 'yes') && (!ownEntry || level('admin', 'approveOwn') === 'yes');
      return true;
    }
    if (role === 'chief_pilot') {
      const on = (key: string) => level('chief_pilot', key) !== 'no';
      switch (action) {
        case 'record.approve': case 'form.approve':
          return !!ctx.record && !aboutSelf && (ownEntry ? on('approveOwn') : level('chief_pilot', 'approveOthers') === 'all');
        case 'record.markNa': case 'record.override': return on('naOverride');
        case 'pilots.onboard': case 'pilots.offboard': return on('onboard');
        case 'record.create': case 'document.upload': return on('enterRecords');
        case 'form.fill': case 'form.sign': return on('checkForms');
        case 'pilot.approveProfile': return on('profileApprove');
        case 'pilot.viewProfile': return on('profileView');
        case 'auditpack.export': return on('auditPacks');
        case 'pilot.editProfile': return false;
        case 'calendar.edit': return level('chief_pilot', 'calendar') === 'all';
        case 'rotations.manage': return on('rotations');
      }
      return !ADMIN_ONLY.includes(action); // sees every binder, medicals included
    }
    if (ADMIN_ONLY.includes(action)) return false;
    switch (role) {
      case 'training_captain':
        // Their own binder is theirs as a pilot (the 'pilot' case), never as its training captain.
        if (own(a, ctx.pilotId)) return false;
        switch (action) {
          case 'pilots.list': case 'dashboard.view': case 'currency.view': return true;
          case 'pilot.view': return captainCoversPilot(a, ctx.pilotId);
          case 'record.view': case 'record.create': case 'document.view': case 'document.upload': case 'form.fill': case 'form.sign':
            if ((action === 'record.create' || action === 'document.upload') && level('training_captain', 'enterRecords') === 'no') return false;
            if ((action === 'form.fill' || action === 'form.sign') && level('training_captain', 'checkForms') === 'no') return false;
            return captainCoversPilot(a, ctx.pilotId) && (ctx.itemId == null ? action !== 'record.create' : captainCoversItem(a, ctx.itemId));
          case 'calendar.view': return true; // which bookings they see: routes/calendar.ts
          // Booking training: for pilots on their aircraft, and only items they may see (never medicals).
          case 'calendar.edit':
            return level('training_captain', 'calendar') === 'fleet' && (ctx.pilotId == null || captainCoversPilot(a, ctx.pilotId)) && (ctx.itemId == null || captainCoversItem(a, ctx.itemId));
          case 'record.approve': case 'form.approve':
            return level('training_captain', 'approveOthers') === 'fleet' && !!ctx.record && !ownEntry && !aboutSelf && captainCoversPilot(a, ctx.pilotId) && captainCoversItem(a, ctx.itemId);
          default: return false;
        }
      case 'auditor':
        // Read-only binders and documents for an inspection; no personal profile details, no changes.
        return ['pilots.list', 'pilot.view', 'record.view', 'document.view', 'dashboard.view', 'currency.view', 'auditpack.export', 'reading.view', 'calendar.view'].includes(action);
      case 'pilot':
        if (!own(a, ctx.pilotId)) return false;
        // Currency only (Admin settings): the status and dates of each item (pilot.view, for My Binder), their own
        // personal details, sending a document to the approval queue, and nothing that shows what is filed: no
        // documents, no records with their notes and history. Forms they are asked to sign are checked in routes/forms.ts.
        if (pilotsCurrencyOnly() && ['document.view', 'record.view'].includes(action)) return false;
        switch (action) {
          case 'pilot.view': case 'record.view': case 'pilot.viewProfile': case 'pilot.editProfile': case 'document.upload': return true;
          case 'record.create': return true; // creates a pending record that someone else must approve
          // A pilot always opens their own personal documents, the ones they supply (licence, medical, passport,
          // outside courses): it is their own information. Checks, flight training and anything else the office
          // files, with its scores and comments, stay closed: the pilot sees the status and dates, never the
          // document. (Without an item, e.g. a loose document, routes/pilots.ts allows only what the pilot uploaded.)
          case 'document.view': return ctx.itemId == null || suppliedByOf(db, ctx.itemId) === 'pilot';
          default: return false;
        }
    }
    return false;
  }

  /** For a training captain reading many items: which items their fleet and role let them see, worked out once
   *  (the same rule as captainCoversItem). The pilot side is checked separately with pilot.view. */
  function captainItems(a: Actor): (itemId: number) => boolean {
    const personal = new Map((db.prepare('SELECT id, personal FROM training_items').all() as { id: number; personal: number }[]).map((r) => [r.id, !!r.personal]));
    const fleets = new Map<number, string[]>();
    for (const r of db.prepare('SELECT DISTINCT it.item_id, t.fleet FROM item_any_tags it JOIN tags t ON t.id = it.tag_id WHERE t.fleet IS NOT NULL').all() as { item_id: number; fleet: string }[])
      (fleets.get(r.item_id) ?? fleets.set(r.item_id, []).get(r.item_id)!).push(r.fleet);
    return (itemId) => {
      if (!personal.has(itemId) || personal.get(itemId)) return false;
      const f = fleets.get(itemId) ?? [];
      return f.length === 0 || f.some((x) => a.fleets.includes(x));
    };
  }

  /** Whether this person may see a document of this pilot's that is attached to records of these items. A document
   *  can be attached to more than one record, so it is visible only if every one of those items lets this person
   *  see documents: a training captain cannot reach a medical by attaching it to a record of an item they cover.
   *  (No items: a loose document; the caller applies the uploaded-by rule.) */
  function canSeeDocumentOf(a: Actor, pilotId: number, itemIds: number[]): boolean {
    if (!itemIds.length) return can(a, 'document.view', { pilotId });
    // One role must allow every item: two roles never add up to open a document neither opens alone.
    return a.roles.some((role) => {
      switch (role) {
        case 'training_captain': return !own(a, pilotId) && captainCoversPilot(a, pilotId) && itemIds.every((id) => captainCoversItem(a, id));
        case 'pilot': return own(a, pilotId) && !pilotsCurrencyOnly() && itemIds.every((id) => suppliedByOf(db, id) === 'pilot');
        default: return itemIds.every((itemId) => canAs(role, a, 'document.view', { pilotId, itemId }));
      }
    });
  }

  function assert(a: Actor, action: Action, ctx: Ctx = {}) {
    if (!can(a, action, ctx)) throw new Forbidden(`Not allowed: ${action}`);
  }
  /** Whether any access this person holds is set to approve records they entered themselves. */
  const approvesOwnEntries = (a: Actor) => a.roles.some((r) => (r === 'admin' || r === 'chief_pilot') && level(r, 'approveOwn') === 'yes');
  return { can, assert, captainItems, canSeeDocumentOf, approvesOwnEntries, currencyOnly };
}
export type Policy = ReturnType<typeof makePolicy>;
