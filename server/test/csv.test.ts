// The guard every spreadsheet download goes through (web/src/csv.ts): typed text never runs as an Excel formula.
import { describe, expect, it } from 'vitest';
import { csvText, safeCell } from '../../web/src/csv';

describe('spreadsheet downloads', () => {
  it.each(['=1+1', '=HYPERLINK("https://evil.example","Sam")', '+1+cmd|\' /C calc\'!A0', '-2+3', '@SUM(A1)', '\t=1+1', '\r=1', '\n=1', ' =1+1', '\u00a0=1', '＝1+1', '＠SUM(A1)', '-', '+1 204 555 0100'])('%j is made plain text', (s) => {
    expect(safeCell(s)).toBe(`'${s}`);
  });
  it.each(['Sam Okafor', "O'Neill", 'Bélanger-Roy', '2026-12-30', 'a=b', '12', '-5', '+3', '-1.5', '-1,5', '80%', '', 'sam@x.ca'])('%j is left as it is', (s) => {
    expect(safeCell(s)).toBe(s);
  });
  it('empty and number cells', () => { expect([null, undefined, 0, -4].map(safeCell)).toEqual(['', '', '0', '-4']); });
  it('quotes what needs it, after the guard, so a separator cannot start a new cell with a formula', () => {
    expect(csvText([['Name', 'Note'], ['=A1,"x"', 'a;=1+1'], ['two\nlines', 7]])).toBe('\uFEFFName,Note\r\n"\'=A1,""x""","a;=1+1"\r\n"two\nlines",7\r\n');
  });
});
