import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { graphMailer, junkRisk, senderAddress } from '../src/lib/mailer.js';
import { defaultSmtpFrom } from '../src/config.js';
import { startFakeGraph } from './helpers/fakeGraph.js';

describe('email through Microsoft Graph', () => {
  let g: Awaited<ReturnType<typeof startFakeGraph>>;
  beforeEach(async () => { g = await startFakeGraph(); });
  afterEach(async () => { await g.close(); });

  it('sends as the configured mailbox with an app-only token, without saving to Sent Items', async () => {
    const m = graphMailer('binder@contoso.ca', g.options().graph);
    expect(m.enabled).toBe(true);
    await m.send('pilot1@demo.local', 'Medical expires in 30 days', 'Hello,\nYour medical expires soon.');
    expect(g.state.mail).toHaveLength(1);
    const sent = g.state.mail[0] as any;
    expect(sent.from).toBe('binder@contoso.ca');
    expect(sent.saveToSentItems).toBe(false);
    expect(sent.message.subject).toBe('Medical expires in 30 days');
    expect(sent.message.body).toEqual({ contentType: 'Text', content: 'Hello,\nYour medical expires soon.' });
    expect(sent.message.toRecipients).toEqual([{ emailAddress: { address: 'pilot1@demo.local' } }]);
    expect(g.state.lastTokenBody).toContain('grant_type=client_credentials');
    expect(g.state.lastTokenBody).toContain('scope=https%3A%2F%2Fgraph.microsoft.com%2F.default');
  });

  it('reuses the token across emails and gets a new one once after a 401', async () => {
    const m = graphMailer('binder@contoso.ca', g.options().graph);
    await m.send('a@demo.local', 's', 't');
    await m.send('b@demo.local', 's', 't');
    expect(g.state.tokenRequests).toBe(1);
    g.state.rejectNextMailToken = true;
    await m.send('c@demo.local', 's', 't');
    expect(g.state.tokenRequests).toBe(2);
    expect(g.state.mail.map((x: any) => x.message.toRecipients[0].emailAddress.address)).toEqual(['a@demo.local', 'b@demo.local', 'c@demo.local']);
  });

  it('explains a missing Mail.Send permission', async () => {
    g.state.mailDenied = true;
    const m = graphMailer('binder@contoso.ca', g.options().graph);
    await expect(m.send('a@demo.local', 's', 't')).rejects.toThrow(/403 ErrorAccessDenied.*Mail\.Send application permission/);
    expect(g.state.mail).toHaveLength(0);
  });

  it('explains a sending address that is not a mailbox', async () => {
    const m = graphMailer('nobody@contoso.ca', g.options().graph);
    await expect(m.send('a@demo.local', 's', 't')).rejects.toThrow(/404 ErrorInvalidUser.*nobody@contoso\.ca is a real mailbox/);
  });
});

describe('junk risk of the SMTP sender', () => {
  it('flags a made-up sender', () => {
    expect(junkRisk('Missinippi Airways Portal <no-reply@localhost>')).toMatch(/not a real address/);
  });
  it('flags a sender on another domain than the login', () => {
    expect(junkRisk('PTR <ptr@missinippiair.ca>', 'someone@gmail.com')).toMatch(/junk/);
  });
  it('accepts the login mailbox as sender', () => {
    expect(junkRisk('PTR <ptr@missinippiair.ca>', 'PTR@missinippiair.ca')).toBeNull();
    expect(senderAddress('PTR <PTR@Missinippiair.ca>')).toBe('ptr@missinippiair.ca');
  });
  it('defaults the sender to the login mailbox', () => {
    expect(defaultSmtpFrom('ptr@missinippiair.ca')).toBe('Missinippi Airways Portal <ptr@missinippiair.ca>');
    expect(defaultSmtpFrom(undefined)).toBe('Missinippi Airways Portal <no-reply@localhost>');
  });
});
