// What the Required reading and Memos and manuals screens share: the shapes the server sends, who a document is for in
// words, and the small pieces (icon, late badge, Remind button) used on more than one of them.
import { useState } from 'react';
import { api } from '../api';
import type { TagInfo } from '../types';
import { useAction, useLoad } from '../ui';

export type Kind = 'sign' | 'reference';
export interface Audience { kind: 'everyone' | 'roles' | 'tags' | 'departments'; roles: string[]; tags: number[]; departments?: number[] }
export interface DeptInfo { id: number; name: string; people: number; jobs: { id: number; name: string }[] }
export interface MemoText { to: string; from: string; body: string }
export interface Rev { id: number; rev: string; file: string; note: string | null; pages: number; resign: boolean; publishedAt: string | null; filename: string | null; memo: MemoText | null }
export interface DocSettings { id: number; title: string; kind: Kind; audience: Audience; dueDays: number; remindBefore: number[]; remindEvery: number | null; tellChief: boolean; notCurrent: boolean; status: 'draft' | 'published' | 'archived'; category: Category | null }
export interface DocRow extends DocSettings { current: Rev | null; draft: Rev | null; publishedAt: string | null; signed: number; total: number; reading: number; overdue: number; nextDue: string | null; opened: number | null; audienceCount: number | null }
/** Someone past their due date on a document. */
export interface LateRow { userId: number; name: string; docId: number; title: string; rev: string; pages: number; dueOn: string; daysLate: number; pagesSeen: number; notCurrent: boolean; remindedAt: string | null }
export interface ListResp { docs: DocRow[]; late: LateRow[] }
export type State = 'signed' | 'reading' | 'not_opened' | 'overdue' | 'withdrawn';
export interface PersonRow { userId: number; name: string; assignedAt: string; dueOn: string; firstOpened: string | null; pagesSeen: number; pages: number; seconds: number; signedAt: string | null; rev: string; state: State; quick: boolean; daysLate: number; remindedAt: string | null }
export interface DocDetail extends DocSettings { current: Rev | null; draft: Rev | null; revisions: (Rev & { signed: number })[]; people: PersonRow[]; readers: { userId: number; name: string; pagesSeen: number; seconds: number; firstOpened: string; lastAt: string }[] }

export const CATEGORIES = ['Memo', 'Manual', 'SOP', 'Bulletin', 'Policy', 'Other'] as const;
export type Category = (typeof CATEGORIES)[number];
export const SHELF: Record<Category, string> = { Memo: 'Memos', Manual: 'Manuals', SOP: 'SOPs', Bulletin: 'Bulletins', Policy: 'Policies', Other: 'Other' };
export const ROLES: [string, string][] = [['pilot', 'Pilots'], ['training_captain', 'Training captains'], ['chief_pilot', 'Chief pilot'], ['admin', 'Admins']];

export const minutes = (s: number) => (s < 60 ? `${s} s` : s < 3600 ? `${Math.round(s / 60)} min` : `${Math.floor(s / 3600)} h ${Math.round((s % 3600) / 60)} min`);
export const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
export const persons = (n: number) => count(n, 'person', 'people');
export const daysFrom = (d: string) => Math.round((Date.parse(`${d}T12:00:00`) - Date.now()) / 86_400_000);
export const initials = (name: string) => name.split(/\s+/).map((w) => w[0]).slice(0, 2).join('').toUpperCase();

/** The list a document is in: signed ones are Required reading, the rest Memos and manuals. */
export const home = (k: Kind) => (k === 'reference' ? { to: '/documents', label: 'Memos and manuals' } : { to: '/reading', label: 'Required reading' });

/** A document's own page, under the list it is in, so the menu lights that list. */
export const docPath = (id: number, k: Kind) => `${home(k).to}/${id}`;

export function useAudienceNames() {
  const tags = useLoad(() => api.get<TagInfo[]>('/tags'));
  const depts = useLoad(() => api.get<{ departments: DeptInfo[] }>('/departments'));
  return { tags: tags.data, tagsError: tags.error, depts: depts.data?.departments ?? [] };
}
export function audienceNames(a: Audience, tags: TagInfo[] | null, depts: DeptInfo[]) {
  if (a.kind === 'everyone') return ['Everyone'];
  if (a.kind === 'departments') return (a.departments ?? []).map((id) => depts.find((d) => d.id === id)?.name ?? '…');
  if (a.kind === 'roles') return a.roles.map((r) => ROLES.find((x) => x[0] === r)?.[1] ?? r);
  return a.tags.map((id) => tags?.find((t) => t.id === id)?.name ?? '…');
}
/** "BE20, Medic +2": as many names as fit on a line. */
export const shortList = (names: string[], keep = 2) => (names.length <= keep + 1 ? names.join(', ') : `${names.slice(0, keep).join(', ')} +${names.length - keep}`);
/** The departments a document is for: the ones picked, or the departments of the jobs picked. */
export function docDepartments(a: Audience, depts: DeptInfo[]): number[] {
  if (a.kind === 'departments') return a.departments ?? [];
  if (a.kind === 'tags') return depts.filter((d) => d.jobs.some((j) => a.tags.includes(j.id))).map((d) => d.id);
  return [];
}

export function DocIcon({ category, memo }: { category?: string | null; memo?: boolean }) {
  return (
    <span className={`dl-icon${memo ? ' memo' : ''}`} aria-hidden="true" title={category ?? undefined}>
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
        {memo ? <><path d="M4 5h16v14H4z" /><path d="M8 9h8M8 12.5h8M8 16h5" /></> : <><path d="M14 3H6.5A1.5 1.5 0 0 0 5 4.5v15A1.5 1.5 0 0 0 6.5 21h11a1.5 1.5 0 0 0 1.5-1.5V8z" /><path d="M14 3v5h5" /><path d="M8.5 13h7M8.5 16.5h5" /></>}
      </svg>
    </span>
  );
}

/** Asks one person, or everyone still outstanding, to read and sign. Says so in place once sent. */
export function RemindButton({ docId, userId, label = 'Remind', className = 'btn small', onSent }: { docId: number; userId?: number; label?: string; className?: string; onSent?: (n: number) => void }) {
  const act = useAction();
  const [sent, setSent] = useState(false);
  return (
    <button className={`${className}${sent ? ' dl-sent' : ''}`} disabled={act.busy || sent} title={act.err ?? undefined}
      onClick={async (e) => { e.stopPropagation(); const r = await act.run(() => api.post<{ reminded: number }>(`/reading/${docId}/remind`, userId ? { userId } : {})); if (r) { setSent(true); onSent?.(r.reminded); } }}>
      {sent ? '✓ Reminded' : act.err ? 'Try again' : label}
    </button>
  );
}
