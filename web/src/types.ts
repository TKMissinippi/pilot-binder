// Shapes the server returns. Kept here so every page agrees on them.
import type { Status } from './api';

export interface TagInfo {
  id: number; name: string; kind: 'independent' | 'combined'; category: string | null; color: string | null; fleet: string | null;
  components: number[]; pilots: number; items: number; directly: number; single_pilot_pax?: number;
}
/** A tag a pilot holds, and how: given directly, combined from given tags, or implied by a position given directly. */
export interface HeldTag { id: number; name: string; kind: 'independent' | 'combined'; category: string | null; color: string | null; fleet: string | null; how: 'given' | 'combined' | 'implied'; components: string[] }

export interface BinderItem {
  /** Training booked on the calendar for this item (the next one), when this person sees the booking. */
  booked?: { id: number; on: string };
  itemId: number; name: string; sectionNum: string; sectionName: string; rule: string; months: number | null; strict: boolean;
  essential: boolean; personal: boolean; assignment: 'active' | 'archived'; why: string;
  record: null | { id: number; completedOn: string | null; expiresOn: string | null; version: number; documentId: number | null; explanation: string | null; viaAlternate?: string; paper?: boolean; lms?: string };
  pending: number; status: Status; daysLeft: number | null;
  /** Keeps them from flying today (server lib/binder.ts). */
  blocks: boolean;
  /** Who files it: the pilot sends it, or the office / a training captain does. */
  by: 'pilot' | 'office';
  na: null | { reason: string; at: string; byName: string | null };
  /** No longer required: since when and why ("Tags changed: BE20 Captain to C550 F/O"). */
  archivedAt?: string | null; archivedReason?: string | null;
  /** A new item not done yet, required from this date. */
  newDueBy?: string;
  /** Check forms signed as not passed for this item, newest first: filed, but never a record (the expiry does not change). */
  failedChecks?: FailedCheck[];
}
export interface FailedCheck { submissionId: number; template: string; itemId: number | null; completedOn: string | null; documentId: number | null; signedBy: string | null; signedAt: string | null; voided?: null | { at: string; by: string | null; reason: string } }
/** A document filed without a record (letters, older paperwork, a failed check not tied to an item). */
export interface OtherDocument { id: number; filename: string; filedAt: string; section: string | null; check: null | { template: string; completedOn: string | null; signedBy: string | null; voided?: boolean } }
/** How far a binder is from complete (server lib/binder.ts progressOf). */
export interface Progress { total: number; done: number; waiting: number; todo: number; expired: number; na: number }
export interface Binder {
  id: number; name: string; status: 'active' | 'offboarded'; licenceType: string; singlePilotPax: boolean; onboardedAt: string | null; offboardedAt: string | null;
  tags: HeldTag[]; overall: Status; progress: Progress; sections: { id: number; num: string; name: string; items: BinderItem[]; progress: Progress }[]; canSeeDocuments: boolean;
  /** Documents filed without a record; empty for people who cannot open documents. */
  other?: OtherDocument[];
  /** Required reading overdue that keeps them from flying. */
  readingOverdue?: string[];
  canMarkNa: boolean;
  /** What this person may do in this binder (set on Access levels); the server checks each again. */
  can: { enter: boolean; sign: boolean; override: boolean; offboard: boolean; profile: boolean; auditPack: boolean };
  /** Training changes waiting for Sync (auto-sync is off). Empty when in step, or for people who cannot sync. */
  syncPending: SyncChange[];
}
export interface PilotRow {
  id: number; name: string; status: 'active' | 'offboarded'; licence_type: string; onboarded_at: string | null; offboarded_at: string | null; user_id: number | null;
  tags: { id: number; name: string; color: string | null; kind: string }[]; positions: string[]; effectiveTags: string[]; attention: string[]; overall: Status;
  counts: { items: number; expired: number; missing: number; due: number; pending: number }; progress: Progress;
  next: { item: string; on: string; daysLeft: number } | null;
  /** Why they can't fly (essential items expired or not done, required reading overdue); empty when ready. */
  cantFly: string[];
  /** The first essential item running out within 30 days, if any (Ready, but soon not). */
  essentialSoon: { item: string; on: string | null; daysLeft: number } | null;
}
export type Holds = 'current' | 'due' | 'expired' | 'pending' | 'na' | 'none';
export interface WaitingItem { itemId: number; itemName: string; needs: string }
export interface SwitchPreview {
  positionsBefore: string[]; positionsAfter: string[]; extrasAdded: string[]; extrasRemoved: string[];
  stays: { count: number; current: number; attention: number };
  added: { itemId: number; itemName: string; change: 'assigned' | 'restored'; holds: Holds; expiresOn: string | null }[];
  archived: { itemId: number; itemName: string; hasRecord: boolean }[];
  waiting: WaitingItem[]; reason: string;
}
export interface SyncChange { itemId: number; itemName: string; change: 'assigned' | 'restored' | 'archived' }
export interface Section { id: number; num: string; name: string }
export interface TrainingItem {
  id: number; name: string; section_id: number; section_num: string; section_name: string; rule: string; months: number | null; strict: boolean;
  essential: boolean; personal: boolean; active: boolean; manual_ref: string | null; notes: string | null; ruleLabel: string; assigned: number;
  anyTags: number[]; allTags: number[]; alternates: number[];
  suppliedBy: 'pilot' | 'office' | null; suppliedByAuto: 'pilot' | 'office';
  /** Licence or permit, Medical...: a label and a filter. */
  kind_id: number | null; kind_name: string | null;
  validity_rule_id: number | null; validity_rule_name: string | null;
  required_from: string | null;
  /** What it is and what to send, shown to the pilot and the approver. */
  description: string | null;
}
export interface ValidityRule {
  id: number; name: string; fixed: 'medical' | 'document' | 'initial' | 'evidence' | 'confirm' | null;
  countsFrom: 'completion' | 'issue'; n: number | null; unit: 'months' | 'years' | 'days' | null; ends: 'end_of_month' | 'same_day' | null;
  windowDays: number | null; lapseMonths: number; items: number; records: number; sentence: string;
  columns: { rule: string; months: number | null; strict: boolean };
}
export interface ItemKind { id: number; key: string | null; name: string; sort: number; personal: boolean | null; suppliedBy: 'pilot' | 'office' | null; rule: string | null; months: number | null; items: number }
export interface ExpiryCalc { expiresOn: string | null; steps: string[]; [k: string]: unknown }
export interface FormField {
  key: string; label: string; type: 'text' | 'textarea' | 'date' | 'select' | 'grade' | 'checkbox' | 'signature'; options?: string[]; required?: boolean;
  // A radio button of the PDF (pdfOption), or a field the PDF shows in more than one place (copyOf: the box it repeats).
  pdfOption?: string; pdfWidget?: number; copyOf?: string;
  pdfName?: string; place?: { page: number; x: number; y: number; w: number; h: number };
  bind?: 'pilot.name' | 'pilot.licenceType' | 'pilot.licenceNumber' | 'pilot.base' | 'examiner.name' | 'today' | 'approver.name' | 'approver.initials'; signer?: 'examiner' | 'candidate';
  // The sign-off step that fills it in (0 = the first). OFFICE_STEP (5): an office box, filled in at approval.
  step?: number;
  // Rules for Validate (server/src/lib/formRules.ts).
  format?: import('../../server/src/lib/formRules').FormatName; pattern?: string; patternHint?: string; notFuture?: boolean; after?: string;
  requiredIf?: { key: string; is?: string }; group?: { name: string; pick: 'one' | 'max1' | 'min1'; when?: string };
  dateStyle?: 'dd/mm/yy' | 'dd/mm/yyyy' | 'long';
  // A date the form prints as three blanks: this box is its day, month or year. The Day box holds the date; a Month
  // or Year box shows its part of it (partOf: the Day box's key).
  datePart?: 'day' | 'month' | 'year'; partOf?: string;
}
export interface FormTemplate { id: number; version: number; name: string; item_id: number | null; fields: FormField[]; fromPdf: boolean; steps?: string[] }
/** Who a sign-off step (or the view list) names: roles, tags (as permission groups) and specific people. */
export interface Who { roles: string[]; tags: number[]; users: number[]; candidate?: boolean; outside?: boolean }
export interface Workflow { steps: { name: string; who: Who }[]; view: Who; rules: { notAboutSelf: boolean; differentPeople: boolean } }
