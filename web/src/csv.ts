// Spreadsheet downloads, for every screen that offers one. Excel runs a cell that starts with = + - or @ as a formula,
// even one someone typed as their name ("=HYPERLINK(...)"), so such text gets an apostrophe in front, which makes it
// plain text (IT security review, Dec 2026). Numbers, negative ones included, stay numbers.

/** One cell's text, safe to open in Excel. */
export function safeCell(v: string | number | null | undefined): string {
  const s = v == null ? '' : String(v);
  if (/^[+-]?\d+([.,]\d+)?%?$/.test(s)) return s;
  // The wide forms of the same signs count in some versions of Excel, and spaces or line breaks before a sign don't stop it.
  return /^[\s\u0000-\u001f\u00a0\ufeff]*[=+\-@\uff1d\uff0b\uff0d\uff20]/.test(s) || /^[\t\r\n]/.test(s) ? `'${s}` : s;
}

/** The whole file. The mark at the start tells Excel it is UTF-8, so names with accents come out right. */
export function csvText(rows: (string | number | null | undefined)[][]): string {
  const cell = (v: string | number | null | undefined) => { const s = safeCell(v); return /[",;\t\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  return `\uFEFF${rows.map((r) => r.map(cell).join(',')).join('\r\n')}\r\n`;
}

/** Saves the rows as a .csv file on this device. */
export function downloadCsv(name: string, rows: (string | number | null | undefined)[][]) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([csvText(rows)], { type: 'text/csv' }));
  a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
