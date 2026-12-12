// The company's name and logo on printed outputs (audit pack, check forms), and times in local time instead of UTC.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PDFDocument, PDFFont, PDFImage, PDFPage } from 'pdf-lib';
import type { DB } from '../db/db.js';
import { timeZone } from '../rules/dates.js';
import { emailBrand, type EmailBrand } from './emailLayout.js';

export interface Brand { name: string; logo: { data: Buffer; png: boolean } | null }

const here = path.dirname(fileURLToPath(import.meta.url));
// The web app ships next to the server (server/dist and web/dist), and in development the source sits beside it.
const BUILT_IN = ['../../../web/dist/missinippi-logo.png', '../../../web/public/missinippi-logo.png'].map((p) => path.resolve(here, p));

/** The name from setup (Admin settings, company), or Missinippi Airways; the logo uploaded at setup, or the built-in one. */
export function brandFor(db: DB, dataDir?: string): Brand {
  let name = 'Missinippi Airways';
  try {
    const r = db.prepare("SELECT value FROM settings WHERE key = 'company'").get() as { value: string } | undefined;
    const n = r ? String(JSON.parse(r.value).name ?? '').trim() : '';
    if (n) name = n;
  } catch { /* keep the default */ }
  const custom = dataDir ? ['logo.png', 'logo.jpg'].map((f) => path.join(dataDir, 'branding', f)).find((p) => fs.existsSync(p)) : undefined;
  const file = custom ?? BUILT_IN.find((p) => fs.existsSync(p));
  let logo: Brand['logo'] = null;
  try { if (file) logo = { data: fs.readFileSync(file), png: file.endsWith('.png') }; } catch { logo = null; }
  return { name, logo };
}

/** The brand on emails: the company name, the logo uploaded at setup or the email-sized built-in one, and the photo. */
export function brandForEmail(db: DB, dataDir?: string): EmailBrand {
  const b = brandFor(db, dataDir);
  const custom = dataDir && ['logo.png', 'logo.jpg'].some((f) => fs.existsSync(path.join(dataDir, 'branding', f)));
  return emailBrand(b.name, custom ? b.logo : null);
}

export async function embedLogo(doc: PDFDocument, b: Brand): Promise<PDFImage | null> {
  if (!b.logo) return null;
  try { return b.logo.png ? await doc.embedPng(b.logo.data) : await doc.embedJpg(b.logo.data); } catch { return null; }
}

/** Logo (top right, at most 120 x 36 points) and the company name, on one page. Returns the logo's height used. */
export function drawBrand(page: PDFPage, logo: PDFImage | null, name: string, font: PDFFont, o: { top?: number; margin?: number } = {}) {
  const { width, height } = page.getSize();
  const m = o.margin ?? 42; const top = o.top ?? height - 24;
  if (logo) {
    const k = Math.min(120 / logo.width, 36 / logo.height);
    page.drawImage(logo, { x: width - m - logo.width * k, y: top - logo.height * k, width: logo.width * k, height: logo.height * k });
  }
  page.drawText(name.replace(/[^\x20-\x7e\xa0-\xff]/g, '?'), { x: m, y: top - 12, size: 10, font });
}

/** "Dec 5, 2026, 1:07 AM EST": a stored UTC time shown in the install's time zone (set at setup). */
export function localStamp(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return new Intl.DateTimeFormat('en-US', { timeZone: timeZone(), month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }).format(d).replace(/ /g, ' ');
}
