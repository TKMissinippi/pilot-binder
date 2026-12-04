// Every request is checked here, on the server. The web app hides buttons a user can't use,
// but hiding is convenience only: this module is what actually enforces access.
import type { DB } from '../db/db.js';

export type Role = 'admin' | 'chief_pilot' | 'training_captain' | 'pilot' | 'auditor';
export interface Actor { id: number; role: Role; fleet: string | null; pilotId: number | null; name: string; }

export type Action =
  | 'settings.manage' | 'users.manage' | 'tags.manage' | 'training.manage' | 'reminders.manage' | 'import.run'
  | 'pilots.list' | 'pilots.onboard' | 'pilots.offboard' | 'pilots.editTags'
  | 'pilot.view' | 'pilot.viewProfile' | 'pilot.editProfile' | 'pilot.approveProfile'
  | 'record.view' | 'record.create' | 'record.approve' | 'record.override'
  | 'document.view' | 'document.upload'
  | 'dashboard.view' | 'currency.view' | 'auditpack.export' | 'audit.view'
  | 'form.fill' | 'form.sign' | 'form.approve';

export interface Ctx { pilotId?: number; itemId?: number; record?: { entered_by: number; pilot_id: number }; }

const ADMIN_ONLY: Action[] = ['settings.manage', 'users.manage', 'tags.manage', 'training.manage', 'reminders.manage', 'import.run', 'pilots.onboard', 'pilots.offboard', 'pilots.editTags', 'record.override', 'audit.view'];

export class Forbidden extends Error { statusCode = 403; }

export function makePolicy(db: DB, opts: { pilotsCanSeeDocs: () => boolean }) {
  const pilotFleets = db.prepare(`SELECT DISTINCT t.fleet FROM pilot_tags pt JOIN tags t ON t.id = pt.tag_id WHERE pt.pilot_id = ? AND t.fleet IS NOT NULL`);
  const itemFleets = db.prepare(`SELECT DISTINCT t.fleet FROM item_any_tags it JOIN tags t ON t.id = it.tag_id WHERE it.item_id = ? AND t.fleet IS NOT NULL`);
  const itemInfo = db.prepare('SELECT personal FROM training_items WHERE id = ?');

  const captainCoversPilot = (a: Actor, pilotId?: number) =>
    !!a.fleet && pilotId != null && (pilotFleets.all(pilotId) as { fleet: string }[]).some((r) => r.fleet === a.fleet);
  const captainCoversItem = (a: Actor, itemId?: number) => {
    if (itemId == null) return false;
    const info = itemInfo.get(itemId) as { personal: number } | undefined;
    if (!info || info.personal) return false;                     // never medical or identity documents
    const fleets = (itemFleets.all(itemId) as { fleet: string }[]).map((r) => r.fleet);
    return fleets.length === 0 || fleets.includes(a.fleet!);      // general items (no fleet) or their own fleet
  };
  const own = (a: Actor, pilotId?: number) => a.pilotId != null && a.pilotId === pilotId;

  function can(a: Actor, action: Action, ctx: Ctx = {}): boolean {
    if (a.role === 'admin') {
      // Nobody approves a record they entered, admins included.
      if ((action === 'record.approve' || action === 'form.approve') && ctx.record && ctx.record.entered_by === a.id) return false;
      return true;
    }
    if (ADMIN_ONLY.includes(action)) return false;
    switch (a.role) {
      case 'chief_pilot':
        if (action === 'record.approve' || action === 'form.approve') return !!ctx.record && ctx.record.entered_by !== a.id && ctx.record.pilot_id !== a.pilotId;
        if (action === 'pilot.editProfile') return false;
        return true; // sees every binder, medicals included; enters and signs records
      case 'training_captain':
        switch (action) {
          case 'pilots.list': case 'dashboard.view': case 'currency.view': return true;
          case 'pilot.view': return captainCoversPilot(a, ctx.pilotId);
          case 'record.view': case 'record.create': case 'document.view': case 'document.upload': case 'form.fill': case 'form.sign':
            return captainCoversPilot(a, ctx.pilotId) && (ctx.itemId == null ? action !== 'record.create' : captainCoversItem(a, ctx.itemId));
          case 'record.approve': case 'form.approve':
            return !!ctx.record && ctx.record.entered_by !== a.id && ctx.record.pilot_id !== a.pilotId && captainCoversPilot(a, ctx.pilotId) && captainCoversItem(a, ctx.itemId);
          default: return false;
        }
      case 'auditor':
        // Read-only binders and documents for an inspection; no personal profile details, no changes.
        return ['pilots.list', 'pilot.view', 'record.view', 'document.view', 'dashboard.view', 'currency.view', 'auditpack.export'].includes(action);
      case 'pilot':
        if (!own(a, ctx.pilotId)) return false;
        switch (action) {
          case 'pilot.view': case 'record.view': case 'pilot.viewProfile': case 'pilot.editProfile': case 'document.upload': return true;
          case 'record.create': return true; // creates a pending record that someone else must approve
          case 'document.view': return opts.pilotsCanSeeDocs();
          default: return false;
        }
    }
    return false;
  }

  function assert(a: Actor, action: Action, ctx: Ctx = {}) {
    if (!can(a, action, ctx)) throw new Forbidden(`Not allowed: ${action}`);
  }
  return { can, assert };
}
export type Policy = ReturnType<typeof makePolicy>;
