import { describe, it, expect } from 'vitest';
import { computeExpiry, RuleError } from '../src/rules/engine.js';

const settings = { renewalWindowDays: 90 };
const pilot = { dob: '1985-06-15', licenceType: 'CPL' as const, singlePilotPax: false };

describe('recurrent items (TPM 2.8.1 / 2.8.2)', () => {
  const item = { rule: 'recurrent' as const, months: 12 };
  it('expires on the 1st of the 13th month', () => {
    expect(computeExpiry({ item, pilot, completedOn: '2026-09-01', settings }).expiresOn).toBe('2027-10-01');
  });
  it('keeps the anniversary when renewed within 90 days (matches the Cirro test)', () => {
    expect(computeExpiry({ item, pilot, completedOn: '2026-11-20', previousExpiry: '2027-01-01', settings }).expiresOn).toBe('2028-01-01');
  });
  it('restarts the cycle when renewed earlier than the window (matches the Cirro test)', () => {
    expect(computeExpiry({ item, pilot, completedOn: '2026-09-01', previousExpiry: '2027-01-01', settings }).expiresOn).toBe('2027-10-01');
  });
  it('restarts the cycle when renewed after expiry', () => {
    expect(computeExpiry({ item, pilot, completedOn: '2027-02-10', previousExpiry: '2027-01-01', settings }).expiresOn).toBe('2028-03-01');
  });
  it('strict items expire to the day', () => {
    expect(computeExpiry({ item: { rule: 'recurrent', months: 24, strict: true }, pilot, completedOn: '2026-03-15', settings }).expiresOn).toBe('2028-03-15');
  });
  it('strict items clamp month ends', () => {
    expect(computeExpiry({ item: { rule: 'recurrent', months: 1, strict: true }, pilot, completedOn: '2027-01-31', settings }).expiresOn).toBe('2027-02-28');
  });
  it('needs a completion date', () => {
    expect(() => computeExpiry({ item, pilot, settings })).toThrow(RuleError);
  });
});

describe('medical (CAR 404.04)', () => {
  const item = { rule: 'medical' as const };
  const m = (p: Partial<typeof pilot>, exam: string) => computeExpiry({ item, pilot: { ...pilot, ...p }, completedOn: exam, settings });
  it('12 months for hire or reward, from the 1st of the next month', () => {
    expect(m({ dob: '1994-05-02', licenceType: 'ATPL' }, '2025-12-10').expiresOn).toBe('2027-01-01');
  });
  it('6 months at 60 or older', () => {
    expect(m({ dob: '1965-03-14', licenceType: 'ATPL' }, '2026-07-03').expiresOn).toBe('2027-02-01');
  });
  it('6 months at 40+ on single-pilot flights with passengers', () => {
    expect(m({ dob: '1982-01-20', singlePilotPax: true }, '2026-08-18').expiresOn).toBe('2027-03-01');
  });
  it('12 months at 40+ when not single-pilot with passengers', () => {
    expect(m({ dob: '1982-01-20', singlePilotPax: false }, '2026-08-18').expiresOn).toBe('2027-09-01');
  });
  it('a 40th birthday inside the period shortens it for single-pilot passenger flying', () => {
    expect(m({ dob: '1986-09-01', singlePilotPax: true }, '2026-03-05').expiresOn).toBe('2026-10-01');
  });
  it('a 60th birthday inside the period shortens it', () => {
    expect(m({ dob: '1966-10-01', licenceType: 'ATPL' }, '2026-04-12').expiresOn).toBe('2026-11-01');
  });
  it('reads the pilot\'s date of birth, not the person entering it', () => {
    // The Cirro bug: an admin entering a 1980-born pilot's medical got 6 months too long.
    expect(m({ dob: '1980-03-01', singlePilotPax: true }, '2026-12-15').expiresOn).toBe('2027-07-01');
  });
  it('private privileges: 60 months under 40, 24 months at 40+', () => {
    expect(m({ dob: '1994-05-02' }, '2025-12-10').privateExpiresOn).toBe('2031-01-01');
    expect(m({ dob: '1965-03-14' }, '2026-07-03').privateExpiresOn).toBe('2028-08-01');
  });
  it('refuses without a date of birth', () => {
    expect(() => m({ dob: null }, '2026-01-01')).toThrow(/date of birth/);
  });
});

describe('other rules', () => {
  it('document dates are taken as printed', () => {
    expect(computeExpiry({ item: { rule: 'document' }, pilot, documentExpiry: '2031-04-04', settings }).expiresOn).toBe('2031-04-04');
  });
  it('initial and evidence items never expire', () => {
    expect(computeExpiry({ item: { rule: 'initial' }, pilot, settings }).expiresOn).toBeNull();
    expect(computeExpiry({ item: { rule: 'evidence' }, pilot, settings }).expiresOn).toBeNull();
  });
  it('items to confirm are flagged', () => {
    expect(computeExpiry({ item: { rule: 'confirm' }, pilot, settings }).needsReview).toBe(true);
  });
});
