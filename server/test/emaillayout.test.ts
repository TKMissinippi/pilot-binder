import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { blocksOf, renderEmail, emailBrand } from '../src/lib/emailLayout.js';
import nodemailer from 'nodemailer';
import { graphMailer, smtpMessage } from '../src/lib/mailer.js';
import { startFakeGraph } from './helpers/fakeGraph.js';

const brand = () => emailBrand('Missinippi Airways');

describe('the branded email layout', () => {
  it('ships the email logo and photo', () => {
    const b = brand();
    expect(b.logo?.png).toBe(true);
    expect(b.photo?.jpeg).toBe(true);
    expect(b.logo!.data.length).toBeLessThan(60_000); // emails stay light
    expect(b.photo!.data.length).toBeLessThan(120_000);
  });

  it('reads a reminder summary as headings, lists and a button, and leaves out the signature', () => {
    const text = 'Hi Sam,\n\nSummary for Dec 12, 2026: 2 items for 1 pilot.\n\nOverdue (1):\n  - Pat Pilot: Medical, expired Dec 1, 2026 (11 days ago)\n\nComing due (1):\n  - Pat Pilot: PPC, expires Jan 5, 2027 (in 24 days)\n\nOpen the dashboard: https://ptr.example.ca/\n\n— PTR';
    expect(blocksOf(text)).toEqual([
      { t: 'p', lines: ['Hi Sam,'] },
      { t: 'p', lines: ['Summary for Dec 12, 2026: 2 items for 1 pilot.'] },
      { t: 'h', text: 'Overdue (1)' },
      { t: 'list', items: ['Pat Pilot: Medical, expired Dec 1, 2026 (11 days ago)'] },
      { t: 'h', text: 'Coming due (1)' },
      { t: 'list', items: ['Pat Pilot: PPC, expires Jan 5, 2027 (in 24 days)'] },
      { t: 'button', label: 'Open the dashboard', url: 'https://ptr.example.ca/' },
    ]);
  });

  it('sets a reason apart and names the button for a password link', () => {
    expect(blocksOf('Your Medical was sent back by Chris and is not filed.\nReason: Photo is blurry\nFix what is asked and send it again.')).toEqual([
      { t: 'p', lines: ['Your Medical was sent back by Chris and is not filed.'] },
      { t: 'note', label: 'Reason', text: 'Photo is blurry' },
      { t: 'p', lines: ['Fix what is asked and send it again.'] },
    ]);
    const reset = blocksOf('Hello Sam,\n\nUse this link within 30 minutes to choose a new one:\nhttps://ptr.example.ca/welcome#abc\n\nThe link works once.');
    expect(reset[2]).toEqual({ t: 'button', label: 'Choose a new password', url: 'https://ptr.example.ca/welcome#abc' });
    expect(blocksOf('Set your password here (link works for 7 days):\nhttps://ptr.example.ca/welcome#x')[1]).toMatchObject({ label: 'Set your password' });
  });

  it('escapes what people typed, and links addresses in a sentence', () => {
    const r = renderEmail('Sent back: <b>Medical</b>', 'Reason: <script>alert(1)</script> & "more"\nOpen https://ptr.example.ca/x and sign in.', brand());
    expect(r.html).not.toContain('<script>');
    expect(r.html).toContain('&lt;script&gt;alert(1)&lt;/script&gt; &amp; &quot;more&quot;');
    expect(r.html).toContain('Sent back: &lt;b&gt;Medical&lt;/b&gt;');
    expect(r.html).toContain('<a href="https://ptr.example.ca/x"');
  });

  it('shows the pictures from the email itself (cid:), never from the web', () => {
    const r = renderEmail('Approved: Medical', 'Your Medical was approved.', brand());
    expect(r.images.map((i) => i.cid)).toEqual(['ptr-logo', 'ptr-photo']);
    expect(r.html).toContain('src="cid:ptr-logo"');
    expect(r.html).toContain('src="cid:ptr-photo"');
    expect(r.html).not.toMatch(/src="https?:/);
    expect(r.html).toContain('<!--[if mso]>'); // fixed width in Outlook for Windows
    expect(r.html).toContain('Missinippi Airways Portal'); // "Portal" is drawn into the built-in logo
    const custom = renderEmail('s', 't', emailBrand('Acme Air', { data: Buffer.from('x'), png: true }));
    expect(custom.html).toContain('>Portal</div>'); // set beside an uploaded logo instead
    const plain = renderEmail('s', 't', { name: 'Acme Air', logo: null, photo: null });
    expect(plain.images).toEqual([]);
    expect(plain.html).toContain('Acme Air');
  });
});

describe('branded email through Microsoft Graph', () => {
  let g: Awaited<ReturnType<typeof startFakeGraph>>;
  beforeEach(async () => { g = await startFakeGraph(); });
  afterEach(async () => { await g.close(); });

  it('sends the HTML with the logo and photo attached inline', async () => {
    const m = graphMailer('binder@contoso.ca', g.options().graph, brand);
    await m.send('pilot1@demo.local', 'Approved: Medical', 'Your Medical was approved.\n\n— PTR');
    const msg = (g.state.mail[0] as any).message;
    expect(msg.body.contentType).toBe('HTML');
    expect(msg.body.content).toContain('Your Medical was approved.');
    expect(msg.body.content).not.toContain('— PTR');
    expect(msg.attachments.map((a: any) => [a.contentId, a.isInline, a['@odata.type']])).toEqual([
      ['ptr-logo', true, '#microsoft.graph.fileAttachment'], ['ptr-photo', true, '#microsoft.graph.fileAttachment'],
    ]);
    expect(Buffer.from(msg.attachments[0].contentBytes, 'base64').subarray(1, 4).toString()).toBe('PNG');
    expect((g.state.mail[0] as any).saveToSentItems).toBe(false);
  });
});

describe('branded email through SMTP', () => {
  it('sends plain text and HTML as alternatives, with the pictures inline', async () => {
    const t = nodemailer.createTransport({ streamTransport: true, buffer: true, newline: 'unix' });
    const info = await t.sendMail(smtpMessage('PTR <binder@contoso.ca>', 'pilot1@demo.local', 'Approved: Medical', 'Your Medical was approved.\n\n— PTR', brand));
    const raw = (info.message as Buffer).toString();
    expect(raw).toMatch(/Content-Type: multipart\/alternative/);
    expect(raw).toMatch(/Content-Type: multipart\/related/);
    expect(raw).toMatch(/Content-Type: text\/plain/);
    expect(raw).toMatch(/Content-Type: text\/html/);
    expect(raw).toMatch(/Content-ID: <ptr-logo>/);
    expect(raw).toMatch(/Content-ID: <ptr-photo>/);
  });

  it('stays plain text without a brand', () => {
    expect(smtpMessage('a@b.ca', 'c@d.ca', 's', 't')).toEqual({ from: 'a@b.ca', to: 'c@d.ca', subject: 's', text: 't' });
  });
});
