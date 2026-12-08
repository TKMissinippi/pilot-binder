// An AeroStudies stand-in held in memory, for the automated tests only (the app always talks to the real one).
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { AeroError, type AeroAdapter, type AeroCompletion, type AeroCourse, type AeroTokens, type TrainingProgress } from '../../src/integrations/aerostudies/adapter.js';

export interface FakeAero extends AeroAdapter {
  courses: AeroCourse[];
  completions: AeroCompletion[];
  calls: string[];
  /** Makes the next calls fail as an expired approval would. */
  expire(): void;
  failCertificates: number;
  apiIdSet: boolean;
  /** Assignments, by handle. finish() marks one done, as if the pilot had passed the course. */
  assignments: Map<string, { email: string; moduleId: string; progress: TrainingProgress; withdrawn: boolean }>;
  /** E-mails AeroStudies has nobody for. */
  unknown: Set<string>;
  finish(token: string, at?: string): void;
  noExam: boolean;
}

export function fakeAero(): FakeAero {
  let n = 0;
  let valid = new Set<string>();
  const f: FakeAero = {
    courses: [], completions: [], calls: [], failCertificates: 0, apiIdSet: true, assignments: new Map(), noExam: false, unknown: new Set(),
    setup: () => ({ apiIdSet: f.apiIdSet, clientPreset: false, baseUrl: 'https://ascent.example.test', found: {}, shapes: {} }),
    async register(o) {
      f.calls.push('register');
      if (!f.apiIdSet) throw new AeroError('The AeroStudies API Access ID has not been added to the server settings yet.');
      if (!o.redirectUri.startsWith('https://')) throw new AeroError('redirect_uri must be https');
      return { clientId: 'client-1', clientSecret: 'secret-1' };
    },
    authorizeUrl: (c, r, s) => `https://ascent.example.test/oauth/authorize?client_id=${c.clientId}&redirect_uri=${encodeURIComponent(r)}&state=${s}`,
    async exchangeCode(_c, code) {
      f.calls.push('token');
      if (code !== 'good-code') throw new AeroError('invalid code', 400);
      return issue();
    },
    async refresh(_c, rt) {
      f.calls.push('refresh');
      if (!rt.startsWith('rt-')) throw new AeroError('invalid_grant', 400, true);
      return issue();
    },
    async listCourses(t) { check(t); f.calls.push('listCourses'); return f.courses.map((c) => ({ ...c })); },
    // AeroStudies' people: everyone who has a course in the list.
    async listPeople(t) {
      check(t); f.calls.push('listPeople');
      const seen = new Map<string, { id: string; email: string | null; name: string | null }>();
      for (const c of f.completions) if (!seen.has(c.lmsUserId)) seen.set(c.lmsUserId, { id: c.lmsUserId, email: c.email ?? null, name: c.name ?? null });
      return [...seen.values()];
    },
    // Like AeroStudies, only for the people asked about.
    async listCompletions(t, o) {
      check(t); f.calls.push(`listCompletions${o.since ? ` since ${o.since.slice(0, 10)}` : ''}`);
      const ids = new Set(o.people.map((p) => p.id));
      return f.completions.filter((c) => ids.has(c.lmsUserId) && (!o.since || !c.completedAt || c.completedAt.slice(0, 10) >= o.since.slice(0, 10))).map((c) => ({ ...c }));
    },
    async certificate(t, c) {
      check(t); f.calls.push(`certificate ${c.key}`);
      if (f.failCertificates > 0) { f.failCertificates--; throw new AeroError('certificate service unavailable', 503); }
      return certificatePdf(c.name ?? c.lmsUserId, c.moduleName ?? c.moduleId, c.completedAt ?? '');
    },
    async assignTraining(t, o) {
      check(t);
      const email = o.emails.find((e) => !f.unknown.has(e));
      if (!email) throw new AeroError(`Nobody in AeroStudies uses ${o.emails.join(' or ')}.`, 404);
      f.calls.push(`assign ${o.moduleId} ${email}`);
      const token = `x-${f.assignments.size + 1}`;
      f.assignments.set(token, { email, moduleId: o.moduleId, progress: { complete: false, percent: 0, completedAt: null }, withdrawn: false });
      return { token, link: `https://ascent.example.test/main/auth/signin?course=${o.moduleId}` };
    },
    async trainingProgress(t, token) { check(t); f.calls.push(`progress ${token}`); return { ...one(token).progress }; },
    async trainingCertificate(t, token) {
      check(t); f.calls.push(`certificate ${token}`);
      if (f.failCertificates > 0) { f.failCertificates--; throw new AeroError('certificate service unavailable', 503); }
      const a = one(token);
      return certificatePdf(a.email, a.moduleId, a.progress.completedAt ?? '');
    },
    async trainingExamPdf(t, token) { check(t); f.calls.push(`exam ${token}`); return f.noExam ? null : certificatePdf('Exam report', one(token).moduleId, ''); },
    async trainingLink(t, token) { check(t); return `https://ascent.example.test/main/auth/signin?course=${one(token).moduleId}`; },
    async withdrawTraining(t, token) { check(t); f.calls.push(`withdraw ${token}`); one(token).withdrawn = true; },
    finish(token, at = new Date().toISOString()) { one(token).progress = { complete: true, percent: 100, completedAt: at }; },
    expire() { valid = new Set(); },
  };
  function one(token: string) { const a = f.assignments.get(token); if (!a) throw new AeroError('Invalid token', 400); return a; }
  function issue(): AeroTokens {
    n++;
    valid.add(`at-${n}`);
    return { accessToken: `at-${n}`, refreshToken: `rt-${n}`, expiresAt: new Date(Date.now() + 3600_000).toISOString() };
  }
  function check(t: AeroTokens) { if (!valid.has(t.accessToken)) throw new AeroError('expired', 401, true); }
  return f;
}

export async function certificatePdf(name: string, course: string, when: string): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([792, 612]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  page.drawText('Certificate of Completion', { x: 72, y: 480, size: 28, font });
  page.drawText(`${name} completed ${course}`, { x: 72, y: 420, size: 16, font });
  page.drawText(`on ${when.slice(0, 10)}`, { x: 72, y: 395, size: 14, font });
  return Buffer.from(await doc.save());
}
