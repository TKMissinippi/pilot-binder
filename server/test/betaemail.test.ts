// The beta sends no real email, whoever it is for: someone onboarded with a real address gets nothing, and the admin is
// shown the link to pass on (IT security review, Dec 2026).
import { afterEach, describe, expect, it } from 'vitest';
import { testApp } from './helpers/app.js';
import { makeContext } from '../src/bootstrap.js';
import { openMemoryDb } from '../src/db/db.js';
import { heldBack } from '../src/lib/mailer.js';

let t: Awaited<ReturnType<typeof testApp>> | null = null;
afterEach(async () => { await t?.close(); t = null; });

describe('email on the beta', () => {
  it('goes to the outbox for every address, even if a mail server were set', async () => {
    t = await testApp({ beta: { accessCode: 'beta-test-code' } });
    const ctx = makeContext({ ...t.ctx.cfg, smtp: { host: '127.0.0.1', port: 9, secure: false, from: 'x@example.ca' } }, { db: openMemoryDb() });
    expect(ctx.mailer.demo).toBe(true);
    for (const to of ['someone@gmail.com', 'pilot1@demo.local']) {
      expect(heldBack(ctx.mailer, to)).toBe(true);
      await ctx.mailer.send(to, 'Hello', 'Text'); // port 9 answers nobody: a real send would fail
    }
    expect((ctx.mailer as any).sent).toHaveLength(2);
    ctx.db.close();
  });
});
