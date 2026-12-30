// The look of every email PTR sends: the company logo, a photo, the message in a white card, and a footer.
// Each email is still written as plain text (that is what the app shows, the email log keeps and the plain-text
// part of the email carries); this turns that text into the HTML part:
//   - a blank line starts a new paragraph; "Hello Sam," and the rest of the text stay as written;
//   - "Overdue (3):" and other short lines ending with ":" before a list become headings;
//   - lines starting "- " or "• " become a list;
//   - "Reason: …" is set apart in a box;
//   - a link on a line of its own, or "Open it: <link>", becomes a button, with the address under it to copy;
//   - "— Missinippi Airways Portal" (or the old "— PTR") at the end is left out: the footer says who it is from.
// Built for Outlook and Microsoft 365 first: tables for layout, inline styles, images attached inline (cid:) so
// Outlook shows them without "download pictures", and nothing that needs scripts, web fonts or background images.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface InlineImage { cid: string; filename: string; contentType: string; content: Buffer }
export interface RichEmail { html: string; images: InlineImage[] }
export interface EmailBrand {
  name: string;
  /** The logo uploaded at setup, or the built-in one. */
  logo: { data: Buffer; png: boolean } | null;
  /** True for the built-in logo, which has "Portal" drawn under the company name. */
  logoHasPtr?: boolean;
  /** The photo under the logo; leave out for none. */
  photo?: { data: Buffer; jpeg: boolean } | null;
}

const here = path.dirname(fileURLToPath(import.meta.url));
// Shipped with the web app (server/dist and web/dist side by side); in development the source sits beside it.
const asset = (f: string) => ['../../../web/dist/email', '../../../web/public/email'].map((d) => path.resolve(here, d, f)).find((p) => fs.existsSync(p));
let cached: { logo: Buffer | null; photo: Buffer | null } | undefined;
function builtIn() {
  if (!cached) {
    const read = (f: string) => { try { const p = asset(f); return p ? fs.readFileSync(p) : null; } catch { return null; } };
    cached = { logo: read('logo.png'), photo: read('banner.jpg') };
  }
  return cached;
}

/** The brand for emails: the logo uploaded at setup (Admin settings, company) when there is one, otherwise the
 *  email-sized built-in logo; and the built-in photo. */
export function emailBrand(name: string, customLogo?: { data: Buffer; png: boolean } | null): EmailBrand {
  const b = builtIn();
  return { name, logo: customLogo ?? (b.logo ? { data: b.logo, png: true } : null), logoHasPtr: !customLogo && !!b.logo, photo: b.photo ? { data: b.photo, jpeg: true } : null };
}

const C = { ink: '#121A24', muted: '#5B6573', line: '#E1E5EB', bg: '#F4F5F7', navy: '#1B2A72', accent: '#E0562B', soft: '#FFF4EF', red: '#B42318' };
const FONT = "'Segoe UI', Arial, Helvetica, sans-serif";
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const URL_RE = /https?:\/\/[^\s<>"]+[^\s<>".,;:!?)]/g;
/** Escapes text and turns web addresses in it into links. */
function inline(s: string) {
  let out = ''; let last = 0;
  for (const m of s.matchAll(URL_RE)) {
    out += esc(s.slice(last, m.index)) + `<a href="${esc(m[0])}" style="color:${C.navy};text-decoration:underline;">${esc(m[0])}</a>`;
    last = m.index! + m[0].length;
  }
  return out + esc(s.slice(last));
}

type Block =
  | { t: 'p'; lines: string[] }
  | { t: 'h'; text: string }
  | { t: 'list'; items: string[] }
  | { t: 'note'; label: string; text: string }
  | { t: 'button'; label: string; url: string };

const BULLET = /^\s*(?:[-•*])\s+(.*)$/;
const LONE_URL = /^\s*(https?:\/\/\S+)\s*$/;
const LABEL_URL = /^\s*([^:]{2,60}):\s*(https?:\/\/\S+)\s*$/;

/** A button's words for a link on a line of its own, from where it goes. */
function labelFor(url: string, before?: string) {
  if (/\/welcome#/.test(url)) return /reset|new password|new one/i.test(before ?? '') ? 'Choose a new password' : 'Set your password';
  if (/\/outside-sign#/.test(url)) return 'Open the form';
  if (/\/pilot\/?$/.test(url)) return 'Open the My Binder app';
  return 'Open the portal';
}

const withoutSignature = (text: string) => text.replace(/\r\n?/g, '\n').replace(/\n+[—-]{1,2}\s*(?:PTR|Missinippi Airways Portal)\s*$/, '').trim();

/** The plain text, read as headings, paragraphs, lists, notes and buttons. */
export function blocksOf(text: string): Block[] {
  const lines = withoutSignature(text).split('\n');
  const out: Block[] = [];
  let para: string[] = [];
  const flush = () => { if (para.length) out.push({ t: 'p', lines: para }); para = []; };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trimEnd();
    const next = lines[i + 1] ?? '';
    if (!line.trim()) { flush(); continue; }
    const b = BULLET.exec(line);
    if (b) {
      flush();
      const last = out[out.length - 1];
      if (last?.t === 'list') last.items.push(b[1]); else out.push({ t: 'list', items: [b[1]] });
      continue;
    }
    const lone = LONE_URL.exec(line);
    if (lone) {
      const before = para.length ? para[para.length - 1] : '';
      flush();
      out.push({ t: 'button', label: labelFor(lone[1], before), url: lone[1] });
      continue;
    }
    const lab = LABEL_URL.exec(line);
    if (lab) { flush(); out.push({ t: 'button', label: /^open it$/i.test(lab[1].trim()) ? 'Open in the portal' : lab[1].trim(), url: lab[2] }); continue; }
    const reason = /^\s*(Reason):\s*(.+)$/.exec(line);
    if (reason) { flush(); out.push({ t: 'note', label: reason[1], text: reason[2] }); continue; }
    // A short line ending with ":" right before a list is that list's heading.
    if (/:\s*$/.test(line) && line.length <= 80 && BULLET.test(next)) { flush(); out.push({ t: 'h', text: line.replace(/:\s*$/, '') }); continue; }
    para.push(line);
  }
  flush();
  return out;
}

function blockHtml(b: Block): string {
  const td = (inner: string, pad = '0 0 16px 0') => `<tr><td style="padding:${pad};font-family:${FONT};font-size:15px;line-height:22px;color:${C.ink};">${inner}</td></tr>`;
  switch (b.t) {
    case 'p': return td(b.lines.map(inline).join('<br>'));
    case 'h': {
      const urgent = /^(overdue|expired)/i.test(b.text);
      return td(`<span style="font-size:13px;line-height:18px;font-weight:bold;letter-spacing:0.5px;text-transform:uppercase;color:${urgent ? C.red : C.navy};">${inline(b.text)}</span>`, '4px 0 6px 0');
    }
    case 'list':
      return td(`<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;">${b.items.map((it) =>
        `<tr><td width="18" valign="top" style="padding:8px 0;border-bottom:1px solid ${C.line};font-family:${FONT};font-size:15px;line-height:22px;color:${C.accent};">&#8226;</td>`
        + `<td valign="top" style="padding:8px 0;border-bottom:1px solid ${C.line};font-family:${FONT};font-size:15px;line-height:22px;color:${C.ink};">${inline(it)}</td></tr>`).join('')}</table>`);
    case 'note':
      return td(`<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td bgcolor="${C.soft}" style="background:${C.soft};border-left:4px solid ${C.accent};padding:12px 14px;font-family:${FONT};font-size:15px;line-height:22px;color:${C.ink};">`
        + `<b>${esc(b.label)}:</b> ${inline(b.text)}</td></tr></table>`);
    case 'button':
      return td(`<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td bgcolor="${C.navy}" style="background:${C.navy};border-radius:6px;padding:12px 22px;">`
        + `<a href="${esc(b.url)}" style="font-family:${FONT};font-size:15px;line-height:20px;font-weight:bold;color:#FFFFFF;text-decoration:none;display:inline-block;">${esc(b.label)}</a></td></tr></table>`
        + `<div style="padding-top:6px;font-family:${FONT};font-size:12px;line-height:16px;color:${C.muted};word-break:break-all;">Or copy this address: ${esc(b.url)}</div>`, '4px 0 20px 0');
  }
}

/** The HTML part of an email and the pictures it shows (attached inline). */
export function renderEmail(subject: string, text: string, brand: EmailBrand): RichEmail {
  const images: InlineImage[] = [];
  const logo = brand.logo ? { cid: 'ptr-logo', filename: brand.logo.png ? 'logo.png' : 'logo.jpg', contentType: brand.logo.png ? 'image/png' : 'image/jpeg', content: brand.logo.data } : null;
  const photo = brand.photo ? { cid: 'ptr-photo', filename: brand.photo.jpeg ? 'photo.jpg' : 'photo.png', contentType: brand.photo.jpeg ? 'image/jpeg' : 'image/png', content: brand.photo.data } : null;
  if (logo) images.push(logo);
  if (photo) images.push(photo);
  const name = esc(brand.name);
  const preheader = esc(withoutSignature(text).replace(/\s+/g, ' ').replace(/^(Hello|Hi) [^,]*, ?/, '').slice(0, 110));
  // The built-in logo already has "Portal" under Missinippi Airways; a logo uploaded at setup gets
  // it beside the logo instead.
  const mark = `<td valign="middle" style="padding:0 0 0 16px;border-left:1px solid ${C.line};font-family:${FONT};">`
    + `<div style="font-size:26px;line-height:28px;font-weight:bold;letter-spacing:1px;color:${C.navy};">Portal</div>`
    + `<div style="font-size:12px;line-height:16px;color:${C.muted};">Missinippi Airways</div></td>`;
  const head = logo && brand.logoHasPtr
    ? `<img src="cid:${logo.cid}" width="240" alt="${name} Portal" style="display:block;width:240px;max-width:240px;height:auto;border:0;outline:none;text-decoration:none;">`
    : `<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>`
      + (logo
        ? `<td valign="middle" style="padding:0 16px 0 0;"><img src="cid:${logo.cid}" width="180" alt="${name}" style="display:block;width:180px;max-width:180px;height:auto;border:0;outline:none;text-decoration:none;"></td>`
        : `<td valign="middle" style="padding:0 16px 0 0;font-family:${FONT};font-size:20px;font-weight:bold;color:${C.navy};">${name}</td>`)
      + `${mark}</tr></table>`;
  const html = `<!DOCTYPE html>
<html lang="en" xmlns="http://www.w3.org/1999/xhtml" xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="x-apple-disable-message-reformatting">
<meta name="color-scheme" content="light">
<meta name="supported-color-schemes" content="light">
<title>${esc(subject)}</title>
<!--[if mso]><noscript><xml><o:OfficeDocumentSettings><o:PixelsPerInch>96</o:PixelsPerInch></o:OfficeDocumentSettings></xml></noscript><![endif]-->
<style>
  body { margin:0; padding:0; }
  a { color:${C.navy}; }
  @media only screen and (max-width:620px) { .wrap { width:100% !important; } .pad { padding-left:20px !important; padding-right:20px !important; } }
</style>
</head>
<body style="margin:0;padding:0;background:${C.bg};" bgcolor="${C.bg}">
<div style="display:none;max-height:0;overflow:hidden;mso-hide:all;font-size:1px;line-height:1px;color:${C.bg};">${preheader}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${C.bg}" style="background:${C.bg};">
<tr><td align="center" style="padding:24px 12px;">
<!--[if mso]><table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0"><tr><td><![endif]-->
<table role="presentation" class="wrap" width="600" cellpadding="0" cellspacing="0" border="0" style="width:600px;max-width:600px;background:#FFFFFF;border:1px solid ${C.line};" bgcolor="#FFFFFF">
<tr><td height="5" bgcolor="${C.accent}" style="height:5px;line-height:5px;font-size:0;background:${C.accent};">&nbsp;</td></tr>
<tr><td class="pad" style="padding:20px 32px;">${head}</td></tr>
${photo ? `<tr><td style="padding:0;font-size:0;line-height:0;"><img src="cid:${photo.cid}" width="600" alt="" style="display:block;width:100%;max-width:600px;height:auto;border:0;outline:none;text-decoration:none;"></td></tr>` : ''}
<tr><td class="pad" style="padding:28px 32px 12px 32px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
<tr><td style="padding:0 0 18px 0;font-family:${FONT};font-size:21px;line-height:28px;font-weight:bold;color:${C.navy};">${esc(subject)}</td></tr>
${blocksOf(text).map(blockHtml).join('\n')}
</table>
</td></tr>
<tr><td class="pad" bgcolor="#F9FAFB" style="padding:16px 32px;background:#F9FAFB;border-top:1px solid ${C.line};font-family:${FONT};font-size:12px;line-height:18px;color:${C.muted};">
<b style="color:${C.ink};">${name}</b> &middot; Portal<br>
This email was sent automatically by the Missinippi Airways Portal. For questions, contact Flight Ops.
</td></tr>
</table>
<!--[if mso]></td></tr></table><![endif]-->
</td></tr>
</table>
</body>
</html>`;
  return { html, images };
}

/** The same email for a browser (the email log's "See it as the email"): the pictures put in the page itself. */
export function emailPreviewHtml(subject: string, text: string, brand: EmailBrand): string {
  const r = renderEmail(subject, text, brand);
  return r.images.reduce((html, i) => html.split(`cid:${i.cid}`).join(`data:${i.contentType};base64,${i.content.toString('base64')}`), r.html);
}
