// Pilots: list, onboarding and offboarding, tags with auto-sync, binder view, personal profile, documents,
// and the pilot's own phone screens (/my/...).
import { today } from '../rules/dates.js';
import { accessOf } from '../security/access.js';
import { overdueBlockers, withReading } from '../lib/reading.js';
import { accountReadyEmail } from '../lib/invites.js';
import { heldBack, heldWhy } from '../lib/mailer.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { offthread } from '../lib/offthread.js';
import { guard, idParam, HttpError, contentDisposition, realDate } from './util.js';
import { requireActor } from '../app.js';
import { nowIso } from '../db/db.js';
import { issueLink, revokeAllSessions } from '../security/auth.js';
import { encryptText, decryptText, sha256 } from '../security/crypto.js';
import { binderFor, bindersFor, overallStatus, loadCatalog, progressOf, type BinderItem } from '../lib/binder.js';
import { previewSync, applySync, waitingItems, previewSwitch, normaliseTags, positionNames, switchText } from '../lib/assignment.js';
import { getPilot, getProfile, setProfile, mask, folderName, pilotTagIds, setPilotTags, APPROVAL_FIELDS, MASKED_FIELDS, type Profile } from '../lib/pilots.js';
import { getSettings } from '../lib/settings.js';
import { loadTagGraph, effectiveTags, fleetsOf, positionsOf, directTagIds, directTagsByPilot, tagSources, singlePilotTags } from '../lib/tags.js';
import { makeGate, within } from '../lib/pace.js';
import { assertActivePilot, createRecord, previewExpiry, recalcMedicals } from '../lib/records.js';
import { hatFor, type Actor, type Checks } from '../security/permissions.js';
import { loadText, searchDocuments, snippet } from '../lib/doctext.js';
import { documentOpener, mayOpenDocument } from '../lib/formFlow.js';
import { failedChecksFor } from '../lib/failedChecks.js';
import { SECTION_ORDER } from '../lib/sections.js';
import { makeApprovalNotices } from '../lib/approvalNotices.js';
import { bookedTraining, bookedKey, seesBooking, type BookedFor } from '../lib/crossLinks.js';
import { coursesFor } from '../integrations/aerostudies/enrolments.js';

const isoDate = realDate();
const ProfileBody = z.object({
  dob: isoDate.optional(), phone: z.string().max(40).optional(), email: z.string().email().max(200).or(z.literal('')).optional(),
  address: z.string().max(300).optional(), emergencyName: z.string().max(120).optional(), emergencyPhone: z.string().max(40).optional(),
  licenceNumber: z.string().max(40).optional(), passportNumber: z.string().max(40).optional(), base: z.string().max(60).optional(),
  licenceType: z.enum(['ATPL', 'CPL', 'MPL', 'PPL']).optional(), singlePilotPax: z.boolean().optional(),
}).strict();

export async function pilotRoutes(app: FastifyInstance) {
  const ctx = app.ctx;
  const { db, key, cfg } = ctx;
  const g = guard(ctx);
  const notices = makeApprovalNotices(ctx.db, ctx.policy, ctx.cfg.publicUrl);

  /** Which of these pilots this person may see at all. `look`: the request's gathered checks. */
  function visiblePilots<P extends { id: number }>(a: Actor, pilots: P[], look: Checks): P[] {
    if (a.role === 'admin' || a.role === 'chief_pilot' || a.role === 'auditor') return pilots;
    if (a.role !== 'training_captain') return pilots.filter((p) => p.id === a.pilotId);
    // Their fleets' pilots, and their own binder if they have one.
    // (Not their own when pilots see only how current they are: they follow theirs in My Binder like any pilot.)
    return pilots.filter((p) => (p.id === a.pilotId ? !look.currencyOnly(a, p.id) : look.can(a, 'pilot.view', { pilotId: p.id })));
  }
  const pilotOr404 = (id: number) => { const p = getPilot(db, id); if (!p) throw new HttpError(404, 'No such pilot'); return p; };

  /** Binder items as this person may see them. `look`: the request's gathered checks; `mayOpen`: which documents they
   *  may open (lib/formFlow.ts documentOpener). */
  function binderView(a: Actor, pilotId: number, items: BinderItem[], look: Checks, mayOpen = documentOpener(db, look, a, items.map((i) => i.record?.documentId))) {
    // A training captain's own binder is shown to them as its pilot, like any pilot's own.
    const hat = hatFor(a, pilotId);
    const own = a.pilotId === pilotId && hat === 'pilot';
    // A training captain sees their fleet's pilots, and of those only their fleet's (and general) items, never
    // personal ones: the same rule as record.view.
    const captainSees = hat !== 'training_captain' ? null : look.can(a, 'pilot.view', { pilotId }) ? look.captainItems(a) : () => false;
    return items
      .filter((i) => !captainSees || (!i.personal && captainSees(i.itemId)))
      .map((i) => ({
        ...i,
        record: i.record && { ...i.record, documentId: (own && i.by !== 'pilot') || !mayOpen(i.record.documentId) ? null : i.record.documentId },
      }));
  }

  // ---------- List ----------
  app.get('/pilots', async (req) => {
    const a = g.allow(req, 'pilots.list');
    const q = z.object({ status: z.enum(['active', 'offboarded', 'all']).default('active') }).parse(req.query);
    const look = ctx.policy.gather();
    const rows = db.prepare(`SELECT id, name, status, licence_type, onboarded_at, offboarded_at, user_id FROM pilots ${q.status === 'all' ? '' : 'WHERE status = ?'} ORDER BY name`).all(...(q.status === 'all' ? [] : [q.status])) as any[];
    // The catalogue, tags, permissions and documents once for the whole list, not once per pilot.
    const cat = loadCatalog(db);
    const graph = cat.graph;
    const direct = directTagsByPilot(db);
    const shown = visiblePilots(a, rows, look);
    const binders = bindersFor(db, shown.map((p) => p.id), undefined, cat);
    const readingLate = overdueBlockers(db); // Required reading overdue on a document that counts against being current
    const mayOpen = documentOpener(db, look, a, [...binders.values()].flatMap((items) => items.map((i) => i.record?.documentId)));
    return shown.map((p) => {
      const given = direct.get(p.id) ?? [];
      const eff = effectiveTags(graph, given);
      const items = binderView(a, p.id, binders.get(p.id)!, look, mayOpen);
      const active = items.filter((i) => i.assignment === 'active');
      const next = active.filter((i) => i.daysLeft != null && i.daysLeft > 0).sort((x, y) => x.daysLeft! - y.daysLeft!)[0];
      // Can they fly: the same rule as Crew currency (BinderItem.blocks, or required reading overdue).
      const cantFly = [...active.filter((i) => i.blocks).map((i) => (i.status === 'pending' ? `${i.name}, waiting for approval` : i.name)), ...(readingLate.get(p.id) ?? []).map((r) => `Required reading: ${r.title}`)];
      const soon = active.filter((i) => i.essential && i.status === 'due30' && i.daysLeft != null).sort((x, y) => x.daysLeft! - y.daysLeft!)[0];
      return {
        ...p, tags: given.map((id) => graph.tags.get(id)!).map((t) => ({ id: t.id, name: t.name, color: t.color, kind: t.kind })), positions: positionsOf(graph, eff).map((t) => t.name).sort(), effectiveTags: [...eff].map((id) => graph.tags.get(id)!.name).sort(), status: p.status, overall: withReading(overallStatus(items), readingLate.get(p.id)),
        readingOverdue: (readingLate.get(p.id) ?? []).map((r) => r.title),
        // Sections with something to act on, for the library's section filter.
        attention: [...new Set(active.filter((i) => ['expired', 'missing', 'due30', 'pending'].includes(i.status) || i.pending > 0).map((i) => `${i.sectionNum} ${i.sectionName}`))],
        progress: progressOf(active),
        counts: { items: active.length, expired: active.filter((i) => i.status === 'expired').length, missing: active.filter((i) => i.status === 'missing').length, due: active.filter((i) => i.status === 'due30').length, pending: active.reduce((n, i) => n + i.pending, 0) },
        next: next ? { item: next.name, on: next.record?.expiresOn, daysLeft: next.daysLeft } : null,
        cantFly, essentialSoon: soon ? { item: soon.name, on: soon.record?.expiresOn ?? soon.newDueBy ?? null, daysLeft: soon.daysLeft } : null,
      };
    });
  });

  // ---------- Onboarding ----------
  const OnboardBody = z.object({
    name: z.string().min(1).max(120), email: z.string().email().max(200), tagIds: z.array(z.number().int()).default([]),
    licenceType: z.enum(['ATPL', 'CPL', 'MPL', 'PPL']).default('CPL'), singlePilotPax: z.boolean().default(false), dob: isoDate.optional(),
    onboardedAt: isoDate.optional(),
  });
  app.post('/pilots/onboard-preview', async (req) => {
    g.allow(req, 'pilots.onboard');
    const b = z.object({ tagIds: z.array(z.number().int()) }).parse(req.body);
    // Preview for a pilot who has nothing yet (id 0 never exists).
    return previewSync(db, 0, b.tagIds).filter((c) => c.change !== 'archived');
  });
  app.post('/pilots', async (req) => {
    g.allow(req, 'pilots.onboard');
    const b = OnboardBody.parse(req.body);
    // Someone who already signs in (an admin or chief pilot who also flies or takes training) gets a binder on the same
    // account: they keep their access and sign-in, and see their own training as well. No invite is sent.
    const existing = db.prepare('SELECT id, status, erased_at FROM users WHERE email = ?').get(b.email) as { id: number; status: string; erased_at: string | null } | undefined;
    if (existing && (existing.erased_at || existing.status === 'disabled')) throw new HttpError(409, 'Someone already uses that email, and their account is turned off.');
    if (existing && db.prepare('SELECT 1 FROM pilots WHERE user_id = ?').get(existing.id)) throw new HttpError(409, 'That person already has a binder.');
    if (existing) {
      const r = db.transaction(() => {
        const pilotId = Number(db.prepare('INSERT INTO pilots (user_id, name, folder, licence_type, single_pilot_pax, onboarded_at) VALUES (?,?,?,?,?,?)')
          .run(existing.id, b.name, folderName(db, b.name), b.licenceType, +b.singlePilotPax, b.onboardedAt ?? today()).lastInsertRowid);
        if (b.dob) setProfile(db, key, pilotId, { dob: b.dob });
        setPilotTags(db, pilotId, b.tagIds);
        return { pilotId, assigned: applySync(db, pilotId, 'Onboarded').length };
      })();
      g.log(req, 'pilot.onboarded', 'pilot', r.pilotId, { tags: b.tagIds, assigned: r.assigned, existingAccount: existing.id });
      return { pilotId: r.pilotId, assigned: r.assigned, emailed: false, existingAccount: true };
    }
    const r = db.transaction(() => {
      const userId = Number(db.prepare("INSERT INTO users (email, name, role) VALUES (?, ?, 'pilot')").run(b.email, b.name).lastInsertRowid);
      const pilotId = Number(db.prepare('INSERT INTO pilots (user_id, name, folder, licence_type, single_pilot_pax, onboarded_at) VALUES (?,?,?,?,?,?)')
        .run(userId, b.name, folderName(db, b.name), b.licenceType, +b.singlePilotPax, b.onboardedAt ?? today()).lastInsertRowid);
      if (b.dob) setProfile(db, key, pilotId, { dob: b.dob });
      setPilotTags(db, pilotId, b.tagIds);
      const changes = applySync(db, pilotId, 'Onboarded');
      return { userId, pilotId, assigned: changes.length, token: issueLink(db, userId, 'invite') };
    })();
    g.log(req, 'pilot.onboarded', 'pilot', r.pilotId, { tags: b.tagIds, assigned: r.assigned });
    const { link, text } = accountReadyEmail(cfg, { name: b.name, email: b.email, link: `${cfg.publicUrl.replace(/\/$/, '')}/welcome#${r.token}`, pilot: true });
    let emailed = false; let why: string | undefined = 'Email is not set up';
    if (ctx.mailer.enabled) {
      why = await ctx.mailer.send(b.email, 'Your Missinippi Airways Portal account', text)
        .then(() => (heldBack(ctx.mailer, b.email) ? heldWhy(ctx.mailer) : undefined), (e) => `The email could not be sent (${(e as Error).message})`);
      emailed = !why;
    }
    return { pilotId: r.pilotId, assigned: r.assigned, emailed, why, link: emailed ? undefined : link };
  });

  // ---------- Offboarding (nothing is deleted: the binder is frozen and kept for audits) ----------
  app.post('/pilots/:id/offboard', async (req) => {
    g.allow(req, 'pilots.offboard');
    const id = idParam(req);
    const p = pilotOr404(id);
    if (p.status === 'offboarded') throw new HttpError(400, 'Already offboarded.');
    const b = z.object({ reason: z.string().min(1).max(500), date: isoDate.optional() }).parse(req.body);
    // Offboarding turns the person's account off. For someone who also has office access that must never lock the
    // office out: not your own account, and an admin's account only by another admin (a chief pilot
    // set to offboard pilots could otherwise turn off an admin's sign-in).
    if (p.user_id) {
      const a = req.actor!;
      const holds = accessOf(db, p.user_id).roles;
      if (p.user_id === a.id) throw new HttpError(400, 'This is your own binder: offboarding it would turn off your own account. Ask another admin to do it.');
      if (holds.includes('admin') && !a.roles.includes('admin')) throw new HttpError(403, 'This person has admin access, so only an admin can offboard them.');
    }
    db.transaction(() => {
      db.prepare("UPDATE pilots SET status = 'offboarded', offboarded_at = ? WHERE id = ?").run(b.date ?? today(), id);
      if (p.user_id) { db.prepare("UPDATE users SET status = 'disabled' WHERE id = ?").run(p.user_id); revokeAllSessions(db, p.user_id); }
      g.log(req, 'pilot.offboarded', 'pilot', id, { reason: b.reason, date: b.date ?? today() }); // saved with the change
    })();
    let archived = true;
    try { await ctx.docs.archivePilot(id); } catch (e) { archived = false; req.log.warn(e, 'archive folder move failed; will show in storage check'); }
    if (!archived) g.log(req, 'pilot.archive_move_failed', 'pilot', id, { foldersMoved: false });
    return { ok: true, foldersMoved: archived };
  });
  app.post('/pilots/:id/reinstate', async (req) => {
    g.allow(req, 'pilots.onboard');
    const id = idParam(req);
    const p = pilotOr404(id);
    // Reinstating turns the account back on, so for someone with admin access it takes an admin (as offboarding does).
    if (p.user_id && accessOf(db, p.user_id).roles.includes('admin') && !req.actor!.roles.includes('admin')) throw new HttpError(403, 'This person has admin access, so only an admin can reinstate them.');
    db.transaction(() => {
      db.prepare("UPDATE pilots SET status = 'active', offboarded_at = NULL WHERE id = ?").run(id);
      if (p.user_id) db.prepare("UPDATE users SET status = 'active' WHERE id = ? AND status = 'disabled'").run(p.user_id);
      applySync(db, id, 'Reinstated');
    })();
    g.log(req, 'pilot.reinstated', 'pilot', id);
    return { ok: true };
  });

  // ---------- Binder ----------
  app.get('/pilots/:id', async (req) => {
    const id = idParam(req);
    const a = g.allow(req, 'pilot.view', { pilotId: id });
    // The binder itself is for staff. A pilot sees only how current they are, in My Binder (GET /my/binder).
    if (ctx.policy.currencyOnly(a, id)) throw new HttpError(403, 'Your binder is kept by the office. My Binder shows how current you are.');
    const p = pilotOr404(id);
    const look = ctx.policy.gather();
    const cat = loadCatalog(db);
    // Training booked on the calendar for an item (lib/crossLinks.ts), as far as this person sees the booking.
    const bookings = look.can(a, 'calendar.view') ? bookedTraining(db, undefined, [id]) : new Map<string, BookedFor>();
    const items = binderView(a, id, binderFor(db, id, undefined, cat), look).map((i) => {
      const b = bookings.get(bookedKey(id, i.itemId));
      return b && i.assignment === 'active' && seesBooking(a, b, id) ? { ...i, booked: { id: b.eventId, on: b.startsOn } } : i;
    });
    // Every tag the pilot holds and how: given directly, combined from given tags, or implied by a position.
    const tags = tagSources(cat.graph, directTagIds(db, id));
    const sections = db.prepare(`SELECT id, num, name FROM sections s ORDER BY ${SECTION_ORDER()}`).all() as { id: number; num: string; name: string }[];
    const seeDocs = look.can(a, 'document.view', { pilotId: id });
    // Checks signed as not passed: filed, never a record, so the expiry does not change. Shown under their item.
    const checks = failedChecksFor(db, id);
    // Documents filed without a record (letters, older paperwork, a failed check not tied to an item): listed under
    // Other documents so nothing filed is out of sight.
    const loose = seeDocs ? (db.prepare(`SELECT d.id, d.filename, d.created_at, s.num || ' ' || s.name AS section FROM documents d LEFT JOIN sections s ON s.id = d.section_id
      WHERE d.pilot_id = ? AND NOT EXISTS (SELECT 1 FROM records r WHERE r.document_id = d.id) AND d.id NOT IN (SELECT sent_document_id FROM form_submissions WHERE sent_document_id IS NOT NULL) ORDER BY d.created_at DESC, d.id DESC`).all(id) as { id: number; filename: string; created_at: string; section: string | null }[]) : [];
    const mayOpen = documentOpener(db, look, a, [...checks.map((c) => c.documentId), ...loose.map((d) => d.id)]);
    const openable = (docId: number | null) => (seeDocs && docId != null && mayOpen(docId) ? docId : null);
    const failed = checks.filter((c) => c.itemId == null || look.can(a, 'record.view', { pilotId: id, itemId: c.itemId }))
      .map((c) => ({ submissionId: c.submissionId, template: c.template, itemId: c.itemId, completedOn: c.completedOn, documentId: openable(c.documentId), signedBy: c.signedBy, signedAt: c.signedAt, voided: c.voided }));
    const onItem = new Set(failed.filter((c) => c.itemId != null && items.some((i) => i.itemId === c.itemId)).map((c) => c.documentId));
    const failedByDoc = new Map(failed.map((c) => [c.documentId, c]));
    // A failed check that is under its item is not repeated here.
    const other = loose
      .filter((d) => !onItem.has(d.id) && mayOpen(d.id))
      .map((d) => { const c = failedByDoc.get(d.id); return { id: d.id, filename: d.filename, filedAt: d.created_at, section: d.section, check: c ? { template: c.template, completedOn: c.completedOn, signedBy: c.signedBy, voided: !!c.voided } : null }; });
    const itemsOut = items.map((i) => ({ ...i, failedChecks: failed.filter((c) => c.itemId === i.itemId) }));
    const late = overdueBlockers(db, [id]).get(id);
    return {
      id, name: p.name, status: p.status, licenceType: p.licence_type, singlePilotPax: !!p.single_pilot_pax, onboardedAt: p.onboarded_at, offboardedAt: p.offboarded_at,
      tags, overall: withReading(overallStatus(items), late), readingOverdue: (late ?? []).map((r) => r.title), progress: progressOf(items), other,
      sections: sections.map((s) => { const own = itemsOut.filter((i) => i.sectionNum === s.num); return { ...s, items: own, progress: progressOf(own) }; }).filter((s) => s.items.length),
      canMarkNa: p.status === 'active' && look.can(a, 'record.markNa', { pilotId: id }),
      // What the binder's buttons offer this person; each is checked again when used.
      can: {
        enter: look.can(a, 'document.upload', { pilotId: id }), sign: look.can(a, 'form.sign', { pilotId: id }), override: look.can(a, 'record.override', { pilotId: id }),
        offboard: look.can(a, 'pilots.offboard', { pilotId: id }), profile: look.can(a, 'pilot.viewProfile', { pilotId: id }), auditPack: look.can(a, 'auditpack.export', { pilotId: id }),
      },
      canSeeDocuments: seeDocs,
      // With auto-sync off, tag and training changes wait here until someone presses Sync in the binder.
      syncPending: p.status === 'active' && look.can(a, 'pilots.editTags', { pilotId: id }) ? previewSync(db, id) : [],
    };
  });

  // Every version of one item, oldest first (the initial and each recurrent).
  app.get('/pilots/:id/items/:itemId/history', async (req) => {
    const id = idParam(req);
    const itemId = Number((req.params as any).itemId);
    const a = g.allow(req, 'record.view', { pilotId: id, itemId });
    const docs = ctx.policy.can(a, 'document.view', { pilotId: id, itemId });
    const rows = db.prepare(`SELECT r.id, r.completed_on, r.expires_on, r.explanation, r.status, r.version, r.replaces_id, r.document_id, r.note, r.override_reason, r.created_at, r.decided_at, r.decision_note,
      e.name AS entered_by, d.name AS decided_by FROM records r JOIN users e ON e.id = r.entered_by LEFT JOIN users d ON d.id = r.decided_by
      WHERE r.pilot_id = ? AND r.item_id = ? ORDER BY r.id`).all(id, itemId) as any[];
    const mayOpen = documentOpener(db, ctx.policy.gather(), a, rows.map((r) => r.document_id));
    return rows.map((r) => ({ ...r, document_id: docs && mayOpen(r.document_id) ? r.document_id : null }));
  });

  // ---------- Not applicable to this pilot ----------
  // An admin can take one assigned item off one pilot's list, with a reason: it stops counting as missing, stops
  // reminders and shows as "Not applicable" (with the reason) in the binder and the audit pack. Undone the same way.
  app.put('/pilots/:id/items/:itemId/not-applicable', async (req) => {
    const id = idParam(req);
    const itemId = Number((req.params as any).itemId);
    g.allow(req, 'record.markNa', { pilotId: id, itemId });
    pilotOr404(id);
    assertActivePilot(db, id);
    const b = z.object({ reason: z.string().trim().min(5, 'Give a reason of at least a few words.').max(500) }).parse(req.body);
    const r = db.prepare("UPDATE assignments SET na_reason = ?, na_by = ?, na_at = ? WHERE pilot_id = ? AND item_id = ? AND status = 'active'").run(b.reason, req.actor!.id, nowIso(), id, itemId);
    if (!r.changes) throw new HttpError(404, 'That item is not assigned to this pilot.');
    g.log(req, 'item.marked_not_applicable', 'pilot', id, { itemId, reason: b.reason });
    return { ok: true };
  });
  app.delete('/pilots/:id/items/:itemId/not-applicable', async (req) => {
    const id = idParam(req);
    const itemId = Number((req.params as any).itemId);
    g.allow(req, 'record.markNa', { pilotId: id, itemId });
    pilotOr404(id);
    assertActivePilot(db, id);
    const before = db.prepare('SELECT na_reason FROM assignments WHERE pilot_id = ? AND item_id = ?').get(id, itemId) as { na_reason: string | null } | undefined;
    if (!before?.na_reason) throw new HttpError(404, 'That item is not marked not applicable.');
    db.prepare('UPDATE assignments SET na_reason = NULL, na_by = NULL, na_at = NULL WHERE pilot_id = ? AND item_id = ?').run(id, itemId);
    g.log(req, 'item.not_applicable_removed', 'pilot', id, { itemId, reason: before.na_reason });
    return { ok: true };
  });

  // ---------- Tags (with auto-sync) ----------
  app.post('/pilots/:id/tags/preview', async (req) => {
    const id = idParam(req);
    g.allow(req, 'pilots.editTags', { pilotId: id });
    const b = z.object({ tagIds: z.array(z.number().int()) }).parse(req.body);
    return previewSync(db, id, b.tagIds);
  });
  // Items a tag in this set points at but that stay unassigned, and what else they need ("BE20 Captain or BE20 F/O").
  app.post('/pilots/:id/tags/waiting', async (req) => {
    const id = idParam(req);
    g.allow(req, 'pilots.editTags', { pilotId: id });
    const b = z.object({ tagIds: z.array(z.number().int()) }).parse(req.body);
    return waitingItems(db, id, b.tagIds);
  });
  // What a switch does, in three groups (stays / new / no longer required), worked out by the real binder read.
  app.post('/pilots/:id/tags/switch-preview', async (req) => {
    const id = idParam(req);
    g.allow(req, 'pilots.editTags', { pilotId: id });
    pilotOr404(id);
    const b = z.object({ tagIds: z.array(z.number().int()) }).parse(req.body);
    return previewSwitch(db, id, normaliseTags(db, b.tagIds));
  });
  app.put('/pilots/:id/tags', async (req) => {
    const id = idParam(req);
    g.allow(req, 'pilots.editTags', { pilotId: id });
    pilotOr404(id);
    assertActivePilot(db, id);
    // positions: what the editor shows the office. If the tags would make other positions (four loose tags combining
    // into a cross product nobody picked), nothing is saved.
    const b = z.object({ tagIds: z.array(z.number().int()), positions: z.array(z.string()).optional() }).parse(req.body);
    const tagIds = normaliseTags(db, b.tagIds);
    const graph = loadTagGraph(db);
    const after = positionNames(graph, tagIds);
    if (b.positions && [...b.positions].sort().join('|') !== after.join('|'))
      throw new HttpError(409, `These tags make ${after.join(', ') || 'no position'}, not ${b.positions.join(', ') || 'no position'}. Choose the positions this pilot holds.`);
    const before = pilotTagIds(db, id);
    const positionsBefore = positionNames(graph, before);
    const reason = switchText(graph, before, tagIds);
    const autoSync = getSettings(db).autoSync;
    const summary = previewSwitch(db, id, tagIds);
    let recalculated = 0;
    const changes = db.transaction(() => {
      const sppBefore = singlePilotTags(db, id).length > 0;
      setPilotTags(db, id, tagIds);
      // Gaining or losing a single-pilot tag (C208B Captain) changes the medical rule.
      if ((singlePilotTags(db, id).length > 0) !== sppBefore) recalculated = recalcMedicals(db, key, id, 'single-pilot flying (tags)', req.actor!.id);
      return autoSync ? applySync(db, id, reason) : [];
    })();
    const counts = { stay: summary.stays.count, added: summary.added.length, archived: summary.archived.length };
    g.log(req, 'pilot.tags_changed', 'pilot', id, { before, after: tagIds, positionsBefore, positionsAfter: after, ...(autoSync ? counts : {}), reason, changes, recalculatedMedicals: recalculated });
    return { changes, recalculated, autoSync, waiting: waitingItems(db, id), summary: autoSync ? summary : null };
  });
  app.post('/pilots/:id/sync', async (req) => {
    const id = idParam(req);
    g.allow(req, 'pilots.editTags', { pilotId: id });
    pilotOr404(id);
    assertActivePilot(db, id);
    const changes = db.transaction(() => applySync(db, id, 'Manual sync'))();
    g.log(req, 'pilot.synced', 'pilot', id, { changes });
    return { changes };
  });

  // ---------- Profile ----------
  function profileFor(a: Actor, pilotId: number) {
    const p = pilotOr404(pilotId);
    const prof = getProfile(key, p);
    const full = a.role === 'admin' || a.pilotId === pilotId;
    const shown: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(prof)) shown[k] = !full && MASKED_FIELDS.has(k) ? mask(v as string) : v;
    const pending = db.prepare("SELECT id, field, requested_at FROM profile_changes WHERE pilot_id = ? AND status = 'pending'").all(pilotId) as any[];
    return { ...shown, licenceType: p.licence_type, singlePilotPax: !!p.single_pilot_pax, singlePilotFromTags: singlePilotTags(db, pilotId), name: p.name, pendingFields: pending.map((x) => x.field) };
  }
  async function updateProfile(req: FastifyRequest, pilotId: number) {
    const a = g.allow(req, 'pilot.editProfile', { pilotId });
    const p = pilotOr404(pilotId);
    const b = ProfileBody.parse(req.body);
    const self = !a.roles.includes('admin'); // only an admin, or the pilot themselves, gets this far
    if (self && !getSettings(db).pilotsCanEditProfile) throw new HttpError(403, 'Profile changes are turned off. Ask an admin.');
    const now: Partial<Profile> = {}; const queued: string[] = []; let recalculated = 0;
    const current = { ...getProfile(key, p), licenceType: p.licence_type, singlePilotPax: !!p.single_pilot_pax } as Record<string, unknown>;
    db.transaction(() => {
      for (const [k, v] of Object.entries(b)) {
        if (v === undefined || current[k] === v) continue;
        if (self && APPROVAL_FIELDS.has(k)) {
          // Moves expiry dates, so it waits for an admin or chief pilot.
          db.prepare("UPDATE profile_changes SET status = 'declined', decided_at = ? WHERE pilot_id = ? AND field = ? AND status = 'pending'").run(nowIso(), pilotId, k);
          db.prepare('INSERT INTO profile_changes (pilot_id, field, new_value_enc, requested_by, requested_at) VALUES (?,?,?,?,?)').run(pilotId, k, encryptText(key, JSON.stringify(v)), a.id, nowIso());
          queued.push(k);
        } else if (k === 'licenceType') db.prepare('UPDATE pilots SET licence_type = ? WHERE id = ?').run(v, pilotId);
        else if (k === 'singlePilotPax') db.prepare('UPDATE pilots SET single_pilot_pax = ? WHERE id = ?').run(v ? 1 : 0, pilotId);
        else (now as any)[k] = v;
      }
      if (Object.keys(now).length) setProfile(db, key, pilotId, now);
      // Staff edits apply at once, so the medical dates follow at once too (queued for someone else to approve).
      const changed = Object.keys(b).filter((k) => APPROVAL_FIELDS.has(k) && !queued.includes(k) && b[k as keyof typeof b] !== undefined && current[k] !== b[k as keyof typeof b]);
      if (changed.length) recalculated = recalcMedicals(db, key, pilotId, changed.join(' and '), a.id);
    })();
    // Field names only: values are personal and stay out of the audit log.
    g.log(req, 'profile.updated', 'pilot', pilotId, { changed: Object.keys(now), queuedForApproval: queued, recalculatedMedicals: recalculated });
    return { saved: Object.keys(now), waitingForApproval: queued, recalculated };
  }
  app.get('/pilots/:id/profile', async (req) => { const id = idParam(req); const a = g.allow(req, 'pilot.viewProfile', { pilotId: id }); return profileFor(a, id); });
  app.patch('/pilots/:id/profile', async (req) => updateProfile(req, idParam(req)));

  app.get('/profile-changes', async (req) => {
    g.allow(req, 'pilot.approveProfile');
    const rows = db.prepare(`SELECT c.id, c.pilot_id, p.name AS pilot, c.field, c.new_value_enc, c.requested_at, u.name AS requested_by FROM profile_changes c
      JOIN pilots p ON p.id = c.pilot_id JOIN users u ON u.id = c.requested_by WHERE c.status = 'pending' ORDER BY c.requested_at`).all() as any[];
    return rows.map(({ new_value_enc, ...r }) => {
      const p = getPilot(db, r.pilot_id)!;
      const cur = { ...getProfile(key, p), licenceType: p.licence_type, singlePilotPax: !!p.single_pilot_pax } as any;
      return { ...r, from: cur[r.field] ?? null, to: JSON.parse(decryptText(key, new_value_enc)) };
    });
  });
  app.post('/profile-changes/:id/decide', async (req) => {
    const a = g.allow(req, 'pilot.approveProfile');
    const id = idParam(req);
    const b = z.object({ approve: z.boolean(), note: z.string().trim().max(1000).optional() }).parse(req.body);
    // Declining needs a reason: the person who asked for the change reads it under Sent for approval.
    if (!b.approve && !b.note) throw new HttpError(400, 'Say why the change is declined.');
    const c = db.prepare("SELECT * FROM profile_changes WHERE id = ? AND status = 'pending'").get(id) as any;
    if (!c) throw new HttpError(404, 'Nothing pending with that id.');
    if (c.requested_by === a.id) throw new HttpError(403, 'You cannot approve your own change.');
    const value = JSON.parse(decryptText(key, c.new_value_enc));
    let recalculated = 0;
    db.transaction(() => {
      db.prepare('UPDATE profile_changes SET status = ?, decided_by = ?, decided_at = ?, decision_note = ? WHERE id = ?').run(b.approve ? 'approved' : 'declined', a.id, nowIso(), b.note || null, id);
      if (!b.approve) return;
      if (c.field === 'licenceType') db.prepare('UPDATE pilots SET licence_type = ? WHERE id = ?').run(value, c.pilot_id);
      else if (c.field === 'singlePilotPax') db.prepare('UPDATE pilots SET single_pilot_pax = ? WHERE id = ?').run(value ? 1 : 0, c.pilot_id);
      else setProfile(db, key, c.pilot_id, { [c.field]: value });
      recalculated = recalcMedicals(db, key, c.pilot_id, c.field, c.requested_by);
    })();
    notices.profileDecided(id);
    g.log(req, b.approve ? 'profile.change_approved' : 'profile.change_declined', 'pilot', c.pilot_id, { field: c.field, recalculatedMedicals: recalculated, ...(b.note ? { note: b.note } : {}) });
    return { ok: true, recalculated };
  });

  // ---------- Documents ----------
  // Uploads: signed-in users only (checked before the body is read, so nobody else can make the server
  // buffer 25 MB), at most 30 a minute per address, and every file goes through the virus scan when one is set up.
  const uploadLimit = { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } };
  // Uploads take turns (lib/pace.ts says why): up to 16 are under way at once, so a few slow phone connections
  // hold up nobody, and of those 4 at a time are scanned, checked and stored. The rest wait with their file
  // still on the way, costing no memory here; a phone that gives up leaves the queue.
  const receiving = makeGate(Number(process.env.PB_UPLOAD_RECEIVE) || 16);
  const uploads = makeGate(Number(process.env.PB_UPLOAD_CONCURRENCY) || 4);
  function connectionGone(reply: FastifyReply) {
    const ac = new AbortController();
    reply.raw.once('close', () => { if (!reply.raw.writableFinished) ac.abort(); });
    return ac.signal;
  }
  type Upload = Awaited<ReturnType<typeof receive>>;
  async function handleUpload<T>(req: FastifyRequest, reply: FastifyReply, work: (up: Upload) => T | Promise<T>): Promise<T> {
    requireActor(req);
    const signal = connectionGone(reply);
    return receiving.run(async () => {
      const up = await within(receive(req), 5 * 60_000, signal, () => req.raw.destroy());
      return uploads.run(async () => { await scanUpload(req, up); return work(up); });
    }, signal);
  }
  async function receive(req: FastifyRequest) {
    const file = await req.file();
    if (!file) throw new HttpError(400, 'No file was sent.');
    const data = await file.toBuffer().catch((e) => {
      if ((e as any).code === 'FST_REQ_FILE_TOO_LARGE') throw new HttpError(413, 'Files must be 25 MB or smaller.');
      throw e;
    });
    if (file.file.truncated) throw new HttpError(413, 'Files must be 25 MB or smaller.');
    const fields: Record<string, string> = {};
    for (const [k, v] of Object.entries(file.fields)) { const f = v as any; if (f && f.type === 'field') fields[k] = String(f.value); }
    return { data, filename: file.filename, fields };
  }
  async function scanUpload(req: FastifyRequest, { data, filename }: { data: Buffer; filename: string }) {
    const file = { filename };
    try {
      const r = await ctx.scanner.scan(data);
      if (!r.clean) {
        g.log(req, 'security.malware_blocked', 'upload', undefined, { filename: file.filename, size: data.length, engine: r.engine, threat: r.threat });
        throw new HttpError(400, 'The virus scan flagged this file, so it was not accepted. If you think that is wrong, tell an admin.');
      }
    } catch (e) {
      if (e instanceof HttpError) throw e;
      g.log(req, 'security.scan_failed', 'upload', undefined, { filename: file.filename, error: (e as Error).message.slice(0, 300) });
      req.log.error(e, 'virus scan failed');
      throw new HttpError(503, 'The file could not be checked for viruses right now. Try again in a few minutes.');
    }
  }

  app.post('/pilots/:id/documents', uploadLimit, async (req, reply) => {
    const id = idParam(req);
    const who = g.allow(req, 'document.upload', { pilotId: id });
    // A pilot sends documents only with the phone app's Send (POST /my/submit), so each one goes to the approval
    // queue with its dates. This office route would file it straight into their binder without anyone checking it.
    if (hatFor(who, id) === 'pilot') throw new HttpError(403, 'Send documents from My Binder in the phone app, so they go to the approval queue.');
    pilotOr404(id);
    assertActivePilot(db, id);
    return handleUpload(req, reply, async (up) => {
      const itemId = up.fields.itemId ? Number(up.fields.itemId) : undefined;
      const a = g.allow(req, 'document.upload', { pilotId: id, itemId });
      const asId = z.coerce.number().int().positive().optional();
      const fieldSection = asId.parse(up.fields.sectionId || undefined);
      if (itemId !== undefined) asId.parse(itemId);
      const sectionId = itemId ? (db.prepare('SELECT section_id FROM training_items WHERE id = ?').get(itemId) as any)?.section_id ?? null : fieldSection ?? null;
      const doc = db.transaction(() => { // saved with its audit entry
        const doc = ctx.docs.stage({ pilotId: id, sectionId, filename: up.filename, data: up.data, uploadedBy: a.id });
        g.log(req, 'document.uploaded', 'document', doc.id, { pilotId: id, itemId, size: doc.size, mime: doc.mime });
        return doc;
      })();
      const stored = await ctx.docs.flush(doc.id);
      ctx.text?.kick();
      return { ...doc, stored };
    });
  });

  // Searching inside documents: every word must appear. Only documents this person may open are returned.
  app.get('/documents/search', async (req) => {
    const a = g.allow(req, 'pilots.list');
    const q = z.object({ q: z.string().trim().min(2).max(200) }).parse(req.query);
    const ids = searchDocuments(db, key, q.q, 1000);
    const one = db.prepare(`SELECT d.id, d.pilot_id, p.name AS pilot, p.status AS pilot_status, d.filename, d.mime, d.created_at, d.uploaded_by,
      r.item_id, i.name AS item, COALESCE(si.num || ' ' || si.name, sd.num || ' ' || sd.name) AS section, r.completed_on, r.expires_on, r.status AS record_status
      FROM documents d JOIN pilots p ON p.id = d.pilot_id
      LEFT JOIN records r ON r.id = (SELECT id FROM records WHERE document_id = d.id ORDER BY id DESC LIMIT 1)
      LEFT JOIN training_items i ON i.id = r.item_id LEFT JOIN sections si ON si.id = i.section_id LEFT JOIN sections sd ON sd.id = d.section_id
      WHERE d.id = ? AND d.id NOT IN (SELECT sent_document_id FROM form_submissions WHERE sent_document_id IS NOT NULL)`);
    const look = ctx.policy.gather();
    const mayOpen = documentOpener(db, look, a, ids);
    const results: any[] = [];
    for (const id of ids) {
      if (!mayOpen(id)) continue; // every record it is on, and for a completed check form only the people that form allows
      const r = one.get(id) as any;
      if (!r || !look.can(a, 'document.view', { pilotId: r.pilot_id, itemId: r.item_id ?? undefined })) continue;
      if ((a.role === 'training_captain' || a.role === 'pilot') && r.item_id == null && r.uploaded_by !== a.id) continue; // same rule as opening it
      results.push(r);
      if (results.length >= 50) break;
    }
    for (const r of results) { const t = loadText(db, key, r.id); r.snippet = t ? snippet(t, q.q) : ''; delete r.uploaded_by; }
    const waiting = (db.prepare("SELECT COUNT(*) n FROM document_text WHERE state = 'pending'").get() as { n: number }).n;
    // The words searched for are not logged (they can be personal details); how many were found is.
    g.log(req, 'document.searched', 'document', undefined, { words: q.q.split(/\s+/).length, found: results.length });
    return { results, more: results.length >= 50, waiting, reading: !!ctx.text };
  });

  app.get('/documents/:id', async (req, reply) => {
    const id = idParam(req);
    const meta = db.prepare('SELECT d.pilot_id, d.uploaded_by, (SELECT item_id FROM records WHERE document_id = d.id LIMIT 1) AS item_id FROM documents d WHERE d.id = ?').get(id) as any;
    if (!meta) throw new HttpError(404, 'No such document');
    const a = g.allow(req, 'document.view', { pilotId: meta.pilot_id, itemId: meta.item_id ?? undefined });
    if ((a.role === 'training_captain' || a.role === 'pilot') && meta.item_id == null && meta.uploaded_by !== a.id) throw new HttpError(403, 'Not allowed: document.view');
    if (!mayOpenDocument(db, ctx.policy, a, id)) throw new HttpError(403, 'Not allowed: this completed form is shown only to the people its form allows.');
    const d = await ctx.docs.read(id);
    // Pages of the flip-through view ask with ?via=book. That counts only when this person really opened this
    // pilot's binder as a book a short while ago, so the security alert can count a flip-through as one binder.
    const via = (req.query as any).via === 'book' && flippedRecently(a.id, meta.pilot_id) ? 'book' : undefined;
    g.log(req, 'document.viewed', 'document', id, { pilotId: meta.pilot_id, source: d!.source, ...(via ? { via } : {}) });
    // A scanned PDF gets its invisible text layer (Ctrl+F, copy) unless the untouched original is asked for.
    let body = d!.data;
    if (d!.mime === 'application/pdf' && !(req.query as any).original) {
      const t = loadText(db, key, id);
      if (t) body = await offthread('withTextLayer', body, t).catch(() => d!.data);
    }
    reply.header('content-type', d!.mime);
    reply.header('content-disposition', contentDisposition((req.query as any).download ? 'attachment' : 'inline', d!.filename));
    reply.header('x-content-type-options', 'nosniff');
    // Browsers refuse to show a PDF in a sandboxed frame, so PDFs get the strict policy without "sandbox";
    // anything else (images) keeps the sandbox too.
    reply.header('content-security-policy', `default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; frame-ancestors 'self'${d!.mime === 'application/pdf' ? '' : '; sandbox'}`);
    reply.header('cross-origin-resource-policy', 'same-origin');
    return reply.send(body);
  });

  // ---------- The binder as a book (flip-through view) ----------
  const BOOK_HOURS = 12;
  const flippedRecently = (actorId: number, pilotId: number) => !!db.prepare(
    "SELECT 1 FROM audit_log WHERE action = 'binder.flipped' AND actor_id = ? AND entity = 'pilot' AND entity_id = ? AND at >= ? LIMIT 1",
  ).get(actorId, String(pilotId), new Date(Date.now() - BOOK_HOURS * 3600_000).toISOString());

  // Everything the flip-through view needs to lay out the binder: a cover, a divider per section, and for each
  // item its current document only (or a "not on file" page); earlier versions stay on file as history, out of the
  // book. Only for people who may open this pilot's documents; each document is still checked when its pages are fetched.
  app.get('/pilots/:id/book', async (req) => {
    const id = idParam(req);
    const a = g.allow(req, 'document.view', { pilotId: id });
    g.allow(req, 'pilot.view', { pilotId: id });
    const p = pilotOr404(id);
    const look = ctx.policy.gather();
    const cat = loadCatalog(db);
    const graph = cat.graph;
    const items = binderView(a, id, binderFor(db, id, undefined, cat), look);
    const direct = directTagIds(db, id);
    const eff = effectiveTags(graph, direct);
    const docRows = db.prepare(`SELECT r.item_id, r.version, r.completed_on, r.expires_on, r.status, r.source, d.id, d.filename, d.mime, d.created_at, t.pages
      FROM records r JOIN documents d ON d.id = r.document_id LEFT JOIN document_text t ON t.document_id = d.id
      WHERE r.pilot_id = ? AND r.status IN ('approved','superseded') ORDER BY r.item_id, r.version DESC, r.id DESC`).all(id) as any[];
    const looseRows = (db.prepare(`SELECT d.id, d.filename, d.mime, d.created_at, d.uploaded_by, t.pages, s.num || ' ' || s.name AS section FROM documents d LEFT JOIN sections s ON s.id = d.section_id
      LEFT JOIN document_text t ON t.document_id = d.id WHERE d.pilot_id = ? AND NOT EXISTS (SELECT 1 FROM records r WHERE r.document_id = d.id) AND d.id NOT IN (SELECT sent_document_id FROM form_submissions WHERE sent_document_id IS NOT NULL) ORDER BY d.id DESC`).all(id) as any[]);
    const checks = failedChecksFor(db, id);
    const mayOpen = documentOpener(db, look, a, [...docRows.map((r) => r.id), ...checks.map((c) => c.documentId), ...looseRows.map((d) => d.id)]);
    const byItem = new Map<number, any[]>();
    for (const r of docRows) {
      const list = byItem.get(r.item_id) ?? [];
      if (!list.some((x) => x.id === r.id) && mayOpen(r.id)) list.push(r);
      byItem.set(r.item_id, list);
    }
    const docOk = (itemId: number) => look.can(a, 'document.view', { pilotId: id, itemId });
    // Checks signed as not passed go behind the item's own documents, marked as such: filed, never a record.
    const failedDocs = new Map<number, any[]>();
    const failedIds = new Set<number>();
    const shownItems = new Set(items.map((i) => i.itemId));
    for (const c of checks) {
      if (c.itemId == null || c.documentId == null || !shownItems.has(c.itemId) || !mayOpen(c.documentId)) continue;
      const d = db.prepare('SELECT d.id, d.filename, d.mime, t.pages FROM documents d LEFT JOIN document_text t ON t.document_id = d.id WHERE d.id = ?').get(c.documentId) as any;
      if (!d) continue;
      failedIds.add(d.id);
      failedDocs.set(c.itemId, [...(failedDocs.get(c.itemId) ?? []), { id: d.id, filename: d.filename, mime: d.mime, pages: d.pages ?? null, completedOn: c.completedOn, current: false, failed: true, voided: !!c.voided, template: c.template }]);
    }
    // pages: known once the text reader has been through the document (null until then; the view counts them itself).
    const asDoc = (r: any, current: boolean) => ({ id: r.id, filename: r.filename, mime: r.mime, pages: r.pages ?? null, version: r.version, completedOn: r.completed_on, expiresOn: r.expires_on, current, paper: r.source === 'paper' });
    // Earlier records of each item (superseded, or approved but replaced), with or without a document.
    const earlierOf = new Map<number, number>();
    const currentIds = new Set(items.map((i) => i.record?.id));
    for (const r of db.prepare(`SELECT item_id, id FROM records WHERE pilot_id = ? AND status IN ('approved','superseded')`).all(id) as { item_id: number; id: number }[])
      if (!currentIds.has(r.id)) earlierOf.set(r.item_id, (earlierOf.get(r.item_id) ?? 0) + 1);
    const bookItem = (i: BinderItem) => {
      const docs = docOk(i.itemId) ? (byItem.get(i.itemId) ?? []) : [];
      const curId = i.record?.documentId ?? null;
      const done = i.record?.completedOn ?? null;
      return {
        itemId: i.itemId, name: i.name, why: i.why, essential: i.essential, status: i.status, daysLeft: i.daysLeft, pending: i.pending,
        completedOn: done, expiresOn: i.record?.expiresOn ?? null, version: i.record?.version ?? null,
        // Only the latest training is in the binder. Earlier versions are kept on file as history (History on the
        // item, the audit pack's training trail and the audit pack with past records), counted here but not shown.
        earlier: earlierOf.get(i.itemId) ?? 0,
        // A check not passed stays in the binder until a newer pass replaces it, the same as the list view.
        documents: [...docs.filter((d) => d.id === curId).map((d) => asDoc(d, true)),
          ...(docOk(i.itemId) ? (failedDocs.get(i.itemId) ?? []).filter((c) => !done || !c.completedOn || c.completedOn >= done) : [])],
      };
    };
    const sections = db.prepare(`SELECT id, num, name FROM sections s ORDER BY ${SECTION_ORDER()}`).all() as { id: number; num: string; name: string }[];
    const out = sections.map((s) => ({ key: s.num, num: s.num, name: s.name, items: items.filter((i) => i.sectionNum === s.num && i.assignment === 'active').map(bookItem) })).filter((s) => s.items.length);
    const archived = items.filter((i) => i.assignment === 'archived').map(bookItem).filter((i) => i.documents.length);
    if (archived.length) out.push({ key: 'archive', num: '', name: 'Archive (no longer required)', items: archived });
    // Documents filed to a section without a record (letters, older paperwork), by the same rule as opening one: a
    // training captain sees only the ones they uploaded, and a form filed without a record shows only to the people
    // that form allows.
    const loose = looseRows
      .filter((d) => !failedIds.has(d.id) && mayOpen(d.id))
      .map((d) => ({ id: d.id, filename: d.filename, mime: d.mime, pages: d.pages ?? null, uploadedAt: d.created_at, section: d.section }));
    const docCount = out.reduce((n, s) => n + s.items.reduce((m, i) => m + i.documents.length, 0), 0) + loose.length;
    const active = items.filter((i) => i.assignment === 'active');
    const counts: Record<string, number> = {};
    for (const i of active) counts[i.status] = (counts[i.status] ?? 0) + 1;
    g.log(req, 'binder.flipped', 'pilot', id, { documents: docCount });
    return {
      id, name: p.name, status: p.status, licenceType: p.licence_type, onboardedAt: p.onboarded_at, offboardedAt: p.offboarded_at,
      base: look.can(a, 'pilot.viewProfile', { pilotId: id }) ? (getProfile(key, p).base ?? null) : null,
      fleets: [...fleetsOf(graph, eff)].sort(),
      positions: positionsOf(graph, eff).map((t) => t.name).sort(),
      tags: tagSources(graph, direct).filter((t) => t.how === 'given').map((t) => ({ id: t.id, name: t.name, color: t.color })),
      overall: overallStatus(active), counts, progress: progressOf(active), sections: out, other: loose, documents: docCount,
    };
  });

  // ---------- The pilot's own screens ----------
  app.get('/my/binder', async (req) => {
    const a = g.allow(req, 'pilot.view', { pilotId: req.actor?.pilotId ?? -1 });
    const all = binderView(a, a.pilotId!, binderFor(db, a.pilotId!), ctx.policy.gather());
    // Currency only (Admin settings): each item's status and dates, never a way to its document.
    const limited = ctx.policy.currencyOnly(a, a.pilotId);
    const docOf = (i: BinderItem) => (limited ? null : i.record?.documentId ?? null);
    const items = all.filter((i) => i.assignment === 'active');
    // Records for a position the pilot no longer holds (King Air papers after a move to the C550): read-only, kept.
    const kept = all.filter((i) => i.assignment === 'archived' && (i.record || i.pending));
    const courses = coursesFor(db, a.pilotId!); // AeroStudies courses the pilot can take from here
    const late = overdueBlockers(db, [a.pilotId!]).get(a.pilotId!);
    return {
      kept: kept.map((i) => ({ itemId: i.itemId, name: i.name, section: `${i.sectionNum} ${i.sectionName}`, expiresOn: i.record?.expiresOn ?? null, completedOn: i.record?.completedOn ?? null, daysLeft: i.daysLeft, pending: i.pending, since: i.archivedAt ?? null, documentId: docOf(i) })),
      overall: withReading(overallStatus(items), late), readingOverdue: (late ?? []).map((r) => r.title), progress: progressOf(items),
      // pos: the item's place in the company's binder layout (the list below is sorted by date instead).
      items: items.map((i, pos) => ({ itemId: i.itemId, name: i.name, section: `${i.sectionNum} ${i.sectionName}`, pos, rule: i.rule, months: i.months, status: i.status, expiresOn: i.record?.expiresOn ?? null, completedOn: i.record?.completedOn ?? null, daysLeft: i.daysLeft, pending: i.pending, why: i.why, documentId: docOf(i),
        by: i.by, naReason: i.na?.reason ?? null, description: i.description ?? null, newDueBy: i.newDueBy ?? null, course: courses.get(i.itemId) ?? null }))
        .sort((x, y) => (x.daysLeft ?? 99999) - (y.daysLeft ?? 99999)),
      canUpload: getSettings(db).pilotsCanUpload, currencyOnly: limited,
    };
  });
  app.post('/my/submit', uploadLimit, async (req, reply) => {
    return handleUpload(req, reply, async (up) => {
      const pilotId = req.actor?.pilotId ?? -1;
      const f = z.object({ itemId: z.coerce.number().int(), completedOn: isoDate.optional(), documentExpiry: isoDate.optional(), note: z.string().max(500).optional() }).parse(up.fields);
      const a = g.allow(req, 'record.create', { pilotId, itemId: f.itemId });
      g.allow(req, 'document.upload', { pilotId, itemId: f.itemId });
      if (!getSettings(db).pilotsCanUpload) throw new HttpError(403, 'Uploads from pilots are turned off. Ask an admin.');
      if (!db.prepare("SELECT 1 FROM assignments WHERE pilot_id = ? AND item_id = ? AND status = 'active'").get(pilotId, f.itemId)) throw new HttpError(400, 'That item is not one of your requirements.');
      // Check the file and the dates before keeping anything, so a refused submission leaves no stray document behind.
      ctx.docs.screen(up.data);
      previewExpiry(db, key, { pilotId, itemId: f.itemId, completedOn: f.completedOn, documentExpiry: f.documentExpiry });
      // The same file for the same item, still waiting: a double tap on Send, or the phone sending again after the
      // answer was lost on a weak connection. Answer with the submission already on file instead of filing it twice.
      // (Nothing between here and createRecord awaits, so two copies arriving together cannot both get past this.)
      const again = db.prepare(`SELECT r.id, r.expires_on, r.explanation FROM records r JOIN documents d ON d.id = r.document_id
        WHERE r.pilot_id = ? AND r.item_id = ? AND r.status = 'pending' AND r.entered_by = ? AND d.sha256 = ? AND r.created_at > ? ORDER BY r.id DESC LIMIT 1`)
        .get(pilotId, f.itemId, a.id, sha256(up.data), new Date(Date.now() - 24 * 3600_000).toISOString()) as { id: number; expires_on: string | null; explanation: string | null } | undefined;
      if (again) return { recordId: again.id, expiresOn: again.expires_on, steps: (again.explanation ?? '').split('\n').filter(Boolean), status: 'pending', alreadyReceived: true };
      const sectionId = (db.prepare('SELECT section_id FROM training_items WHERE id = ?').get(f.itemId) as any).section_id;
      const { doc, rec } = db.transaction(() => { // saved with its audit entry
        const doc = ctx.docs.stage({ pilotId, sectionId, filename: up.filename, data: up.data, uploadedBy: a.id });
        const rec = createRecord(db, key, { pilotId, itemId: f.itemId, completedOn: f.completedOn, documentExpiry: f.documentExpiry, documentId: doc.id, note: f.note }, a.id);
        g.log(req, 'record.submitted', 'record', rec.id, { pilotId, itemId: f.itemId, documentId: doc.id });
        return { doc, rec };
      })();
      await ctx.docs.flush(doc.id);
      ctx.text?.kick();
      // The pilot sees the date the rules give, but not the document once it is sent.
      return { recordId: rec.id, expiresOn: rec.expiresOn, steps: rec.steps, status: 'pending' };
    });
  });
  app.post('/my/preview', async (req) => {
    const pilotId = req.actor?.pilotId ?? -1;
    const b = z.object({ itemId: z.number().int(), completedOn: isoDate.optional(), documentExpiry: isoDate.optional() }).parse(req.body);
    g.allow(req, 'record.create', { pilotId, itemId: b.itemId });
    return previewExpiry(db, key, { pilotId, ...b });
  });
  app.get('/my/profile', async (req) => { const pilotId = req.actor?.pilotId ?? -1; const a = g.allow(req, 'pilot.viewProfile', { pilotId }); return profileFor(a, pilotId); });
  app.patch('/my/profile', async (req) => updateProfile(req, req.actor?.pilotId ?? -1));
}
