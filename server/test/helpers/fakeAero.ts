// An AeroStudies stand-in held in memory, for the automated tests only (the app always talks to the real one).
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { AeroError, type AeroAdapter, type AeroCompletion, type AeroCourse, type AeroTokens, type ExpressProgress } from '../../src/integrations/aerostudies/adapter.js';

export interface FakeAero extends AeroAdapter {
  courses: AeroCourse[];
  completions: AeroCompletion[];
  calls: string[];
  /** Makes the next calls fail as an expired approval would. */
  expire(): void;
  failCertificates: number;
  apiIdSet: boolean;
  /** Express assignments, by token. finish() marks one done, as if the pilot had passed the course. */
  assignments: Map<string, { email: string; firstName: string; lastName: string; moduleId: string; returnUrl?: string; progress: ExpressProgress; withdrawn: boolean }>;
  finish(token: string, at?: string): void;
  noExam: boolean;
}

export function fakeAero(): FakeAero {
  let n = 0;
  let valid = new Set<string>();
  const f: FakeAero = {
    courses: [], completions: [], calls: [], failCertificates: 0, apiIdSet: true, assignments: new Map(), noExam: false,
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
    async listCompletions(t, o) {
      check(t); f.calls.push(`listCompletions${o.since ? ` since ${o.since.slice(0, 10)}` : ''}`);
      return f.completions.filter((c) => !o.since || !c.completedAt || c.completedAt.slice(0, 10) >= o.since.slice(0, 10)).map((c) => ({ ...c }));
    },
    async certificate(t, c) {
      check(t); f.calls.push(`certificate ${c.key}`);
      if (f.failCertificates > 0) { f.failCertificates--; throw new AeroError('certificate service unavailable', 503); }
      return certificatePdf(c.name ?? c.lmsUserId, c.moduleName ?? c.moduleId, c.completedAt ?? '');
    },
    async expressAssign(t, o) {
      check(t); f.calls.push(`assign ${o.moduleId} ${o.email}`);
      const token = `x-${f.assignments.size + 1}`;
      f.assignments.set(token, { ...o, progress: { complete: false, percent: 0, completedAt: null }, withdrawn: false });
      return { token, link: `https://ascent.example.test/student/express_learn/${token}` };
    },
    async expressProgress(t, token) { check(t); f.calls.push(`progress ${token}`); return { ...one(token).progress }; },
    async expressCertificate(t, token) {
      check(t); f.calls.push(`certificate ${token}`);
      if (f.failCertificates > 0) { f.failCertificates--; throw new AeroError('certificate service unavailable', 503); }
      const a = one(token);
      return certificatePdf(`${a.firstName} ${a.lastName}`, a.moduleId, a.progress.completedAt ?? '');
    },
    async expressExamPdf(t, token) { check(t); f.calls.push(`exam ${token}`); return f.noExam ? null : certificatePdf('Exam report', one(token).moduleId, ''); },
    async expressLink(t, token) { check(t); one(token); return `https://ascent.example.test/student/express_learn/${token}`; },
    async expressWithdraw(t, token) { check(t); f.calls.push(`withdraw ${token}`); one(token).withdrawn = true; },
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
