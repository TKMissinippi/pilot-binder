// Validate's rules (lib/formRules.ts), checked here once: the tablet runs the same file before signing, the server
// runs it again when the form is signed.
import { describe, expect, test } from 'vitest';
import { checkAnswers, formResult, formatDate, parseDate, tidyGrade, withImplicitRules, type RuleField } from '../src/lib/formRules.js';
import { validateFormData, checkFields, FieldDef } from '../src/lib/forms.js';

const T = '2026-12-06';
const box = (key: string, label: string, o: Partial<RuleField> = {}): RuleField => ({ key, label, type: 'text', ...o });
const keys = (fields: RuleField[], data: Record<string, unknown>) => checkAnswers(fields, data, { today: T }).map((p) => `${p.key}: ${p.message}`);

describe('dates as forms print them', () => {
  test('dd/mm/yy, dd/mm/yyyy, bare digits and ISO; day first; real dates only', () => {
    expect(parseDate('04/12/26', T)).toBe('2026-12-04');
    expect(parseDate('4/12/2026', T)).toBe('2026-12-04');
    expect(parseDate('041226', T)).toBe('2026-12-04');
    expect(parseDate('04.12.26', T)).toBe('2026-12-04');
    expect(parseDate('2026-12-04', T)).toBe('2026-12-04');
    expect(parseDate('31/02/26', T)).toBeNull();
    expect(parseDate('12/31/26', T)).toBeNull();
    expect(parseDate('4/12', T)).toBeNull();
    // A two-digit year far ahead is last century (a date of birth).
    expect(parseDate('01/05/68', T)).toBe('1968-05-01');
    expect(formatDate('2026-12-04', 'dd/mm/yy')).toBe('04/12/26');
    expect(formatDate('2026-12-04', 'dd/mm/yyyy')).toBe('04/12/2026');
    expect(formatDate('2026-12-04')).toBe('Dec 4, 2026');
  });
});

describe('checkAnswers', () => {
  test('required, formats and own patterns', () => {
    const f = [box('name', 'Name of pilot', { required: true }), box('lic', 'Licence number', { format: 'licence' }), box('reg', 'Registration', { format: 'registration' }),
      box('mark', 'Row 1 mark', { format: 'su' }), box('ini', 'Initials', { pattern: '^[A-Z]{2,3}$', patternHint: '2 or 3 capital letters' })];
    expect(keys(f, { lic: 'abc', reg: 'GMSA', mark: 'x', ini: 'tk' })).toEqual([
      'name: Name of pilot is required', 'lic: Licence number: use letters and numbers, e.g. ATPL-A 501234', 'reg: Registration: use C-XXXX, e.g. C-GMSA',
      'mark: Row 1 mark: use S (satisfactory) or U (unsatisfactory)', 'ini: Initials: use 2 or 3 capital letters']);
    expect(keys(f, { name: 'Erik', lic: 'ATPL-A 501234', reg: 'C-GMSA', mark: 'u', ini: 'TK' })).toEqual([]);
  });
  test('dates: real, not in the future, after another date', () => {
    const f = [box('d', 'Check date', { type: 'date', notFuture: true, dateStyle: 'dd/mm/yy' }), box('v', 'Valid to', { type: 'date', after: 'd' })];
    expect(keys(f, { d: '04/12/2', v: '' })).toEqual(['d: Check date: use dd/mm/yy, e.g. 06/12/26']);
    expect(keys(f, { d: '2026-12-07' })).toEqual(['d: Check date cannot be in the future. Check the year.']);
    expect(keys(f, { d: '2026-12-04', v: '2026-12-04' })).toEqual(['v: Valid to must be after Check date']);
    expect(keys(f, { d: '2026-12-04', v: '2027-12-31' })).toEqual([]);
  });
  test('tick box groups: exactly one, at most one (only when the row is marked), at least one', () => {
    const f = [
      box('cp', 'Chief Pilot', { type: 'checkbox', group: { name: 'who', pick: 'one' } }), box('dtp', 'Designated Training Pilot', { type: 'checkbox', group: { name: 'who', pick: 'one' } }),
      box('m15', 'Row 15 mark'),
      box('pa', 'PA', { type: 'checkbox', group: { name: 'r15', pick: 'max1', when: 'm15' } }), box('npa', 'NPA', { type: 'checkbox', group: { name: 'r15', pick: 'max1', when: 'm15' } }),
      box('co', 'Co-pilot', { type: 'checkbox', group: { name: 'kind', pick: 'min1' } }), box('rec', 'Recurrent', { type: 'checkbox', group: { name: 'kind', pick: 'min1' } }),
    ];
    expect(keys(f, { cp: true, dtp: true, pa: true, npa: true })).toEqual(['cp: Tick only one of Chief Pilot or Designated Training Pilot', 'co: Tick at least one of Co-pilot or Recurrent']);
    expect(keys(f, { m15: 'S', pa: true, npa: true, rec: true, dtp: true })).toEqual(['pa: Tick only one of PA or NPA']);
    expect(keys(f, {})).toEqual(['cp: Tick one of Chief Pilot or Designated Training Pilot', 'co: Tick at least one of Co-pilot or Recurrent']);
  });
  test('needed only when another box is filled in, or has a given answer', () => {
    const f = [box('m', 'Row 9 mark', { format: 'su' }), box('c', 'Row 9 comments', { requiredIf: { key: 'm', is: 'U' } }),
      box('t', 'Abnormal (row 24)', { requiredIf: { key: 'm24' } }), box('m24', 'Row 24 mark')];
    expect(keys(f, { m: 'u', m24: 'S' })).toEqual(['c: Row 9 comments is needed when Row 9 mark is U', 't: Abnormal (row 24) is needed when Row 24 mark is filled in']);
    expect(keys(f, { m: 'S' })).toEqual([]);
  });
  test('rules naming a box of another sign-off step are skipped', () => {
    expect(keys([box('c', 'Comments', { requiredIf: { key: 'later' } })], { later: 'x' })).toEqual([]);
  });
});

describe('the form\'s own pass or fail', () => {
  const f = [box('passed', 'Passed', { type: 'checkbox' }), box('failed', 'Failed', { type: 'checkbox' })];
  test('Passed and Failed tick boxes count as the result, and take exactly one tick', () => {
    expect(formResult(f, { passed: true })).toBe('pass');
    expect(formResult(f, { failed: true })).toBe('fail');
    expect(formResult(f, { passed: true, failed: true })).toBeNull();
    expect(keys(withImplicitRules(f), { passed: true, failed: true })).toEqual(['passed: Tick only one of Passed or Failed']);
    expect(keys(withImplicitRules(f), {})).toEqual(['passed: Tick one of Passed or Failed']);
  });
  test('the server checks the same rules when a form is signed', () => {
    const fields = [FieldDef.parse({ key: 'passed', label: 'Passed', type: 'checkbox' }), FieldDef.parse({ key: 'failed', label: 'Failed', type: 'checkbox' }),
      FieldDef.parse({ key: 'reg', label: 'Registration', type: 'text', format: 'registration', required: true })];
    expect(validateFormData(fields, { reg: 'GMSA' }).problems).toEqual(['Tick one of Passed or Failed', 'Registration: use C-XXXX, e.g. C-GMSA']);
    expect(validateFormData(fields, { reg: 'C-GMSA', failed: true }).problems).toEqual([]);
  });
  test('a template cannot point a rule at a box it does not have, or keep a broken pattern', () => {
    expect(checkFields([FieldDef.parse({ key: 'v', label: 'Valid to', type: 'date', after: 'gone' })], null)).toEqual(['Valid to: "must be after" names a field the form no longer has.']);
    expect(() => FieldDef.parse({ key: 'x', label: 'X', type: 'text', pattern: '([' })).toThrow();
  });
});

describe('tidyGrade: a grade printed the same way in every box', () => {
  const rule = { type: 'text' as const, pattern: '^\\s*([Bb]\\s?[1-4]?|[1-4]|[Nn]\\s?/?\\s?[Aa])\\s*$' };
  test('writes briefed, N/A and letters one way', () => {
    expect(tidyGrade(rule, ' b 3 ')).toBe('B3');
    expect(tidyGrade(rule, 'b')).toBe('B');
    expect(tidyGrade(rule, 'n/a')).toBe('N/A');
    expect(tidyGrade(rule, 'NA')).toBe('N/A');
    expect(tidyGrade(rule, ' 2')).toBe('2');
    expect(tidyGrade({ type: 'text', format: 'su' }, 's')).toBe('S');
  });
  test('leaves other answers and boxes with no rule as typed', () => {
    expect(tidyGrade(rule, 'Good flight')).toBe('Good flight');
    expect(tidyGrade({ type: 'text' }, 'b3')).toBe('b3');
    expect(tidyGrade({ type: 'textarea', pattern: 'x' }, 'n/a')).toBe('n/a');
  });
});
