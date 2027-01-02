// The master key's file locked to the Windows server (security/keyLock.ts), and changing the master key for everything
// it opens, the encrypted database included (scripts/rekey.ts).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { masterKeyFromText, readKey } from '../src/config.js';
import { isLockedFile, keyCopyText, lockKeyFile, unlockText, type Locker } from '../src/security/keyLock.js';
import { openDb } from '../src/db/db.js';
import { seedDefaults } from '../src/bootstrap.js';
import { audit, useAuditKey, verifyAuditChain } from '../src/security/audit.js';
import { encryptBuffer, decryptBuffer } from '../src/security/crypto.js';
import { readSecrets, readSetupState, writeSecrets, writeSetupState } from '../src/setup/configfiles.js';
import { setProfile, getProfile } from '../src/lib/pilots.js';

const windows = process.platform === 'win32';
const dirs: string[] = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-key-')); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

const server = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const script = (name: string, args: string[], env: Record<string, string>) => {
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('PB_')));
  const r = spawnSync(process.execPath, ['--import', 'tsx', path.join(server, 'src/scripts', `${name}.ts`), ...args], { cwd: server, env: { ...clean, ...env }, encoding: 'utf8' });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
};
/** Stands in for Windows: another "server" (another pad) can't open what this one locked. */
const machine = (): Locker => { const k = crypto.randomBytes(32); return { protect: (b) => encryptBuffer(k, b), unprotect: (b) => decryptBuffer(k, b) }; };

describe('master key file', () => {
  it('locked, it holds no key, opens on this server, and opens on no other', () => {
    const f = path.join(tmp(), 'master.key'), key = crypto.randomBytes(32), here = machine();
    fs.writeFileSync(f, `${key.toString('base64')}\n`);
    expect(isLockedFile(f)).toBe(false);
    lockKeyFile(f, key, here);
    const text = fs.readFileSync(f, 'utf8');
    expect(isLockedFile(f)).toBe(true);
    expect(text).not.toContain(key.toString('base64'));
    expect(masterKeyFromText(text)).toBeNull();
    expect(unlockText(text, here).equals(key)).toBe(true);
    expect(() => unlockText(text, machine())).toThrow(/copy from the password vault/);
  });

  it('is left as it was when Windows does not give the same key back', () => {
    const f = path.join(tmp(), 'master.key'), key = crypto.randomBytes(32), k = `${key.toString('base64')}\n`;
    fs.writeFileSync(f, k);
    expect(() => lockKeyFile(f, key, { protect: (b) => b, unprotect: () => Buffer.alloc(32) })).toThrow(/left as it was/);
    expect(fs.readFileSync(f, 'utf8')).toBe(k);
  });

  it('the copy for the vault holds the key itself, readable by key-check and by a new server', () => {
    const key = crypto.randomBytes(32);
    expect(masterKeyFromText(keyCopyText(key, 'SRV01'))?.equals(key)).toBe(true);
  });

  it.runIf(windows)('Windows itself: locks, opens again, and the server and its commands start with the locked file', () => {
    const dir = tmp(), f = path.join(dir, 'master.key'), copy = path.join(dir, 'vault.txt'), key = crypto.randomBytes(32);
    fs.writeFileSync(f, `${key.toString('base64')}\n`);
    const env = { PB_MASTER_KEY_FILE: f, PB_DATA_DIR: path.join(dir, 'data'), PB_BACKUP_DIR: path.join(dir, 'backups') };
    const no = script('protect-key', [], env);
    expect(no.code, no.out).toBe(1);
    expect(isLockedFile(f)).toBe(false);
    const saved = script('protect-key', ['--save-copy', copy], env);
    expect(saved.code, saved.out).toBe(0);
    const yes = script('protect-key', ['--yes'], env);
    expect(yes.code, yes.out).toBe(0);
    expect(isLockedFile(f)).toBe(true);
    const old = process.env.PB_MASTER_KEY_FILE;
    process.env.PB_MASTER_KEY_FILE = f;
    try { expect(readKey().equals(key)).toBe(true); } finally { if (old === undefined) delete process.env.PB_MASTER_KEY_FILE; else process.env.PB_MASTER_KEY_FILE = old; }
    expect(script('key-check', ['--key-file', copy], env).out).toMatch(/MATCH/);
    expect(script('key-check', ['--key-file', f], env).out).toMatch(/NOT A USABLE COPY/);
  }, 180_000);

  it.runIf(!windows)('elsewhere: a file locked by a Windows server says so', () => {
    const f = path.join(tmp(), 'master.key');
    fs.writeFileSync(f, 'windows-locked:AAAA\n');
    const old = process.env.PB_MASTER_KEY_FILE;
    process.env.PB_MASTER_KEY_FILE = f;
    try { expect(() => readKey()).toThrow(/locked to the Windows server it came from/); } finally { if (old === undefined) delete process.env.PB_MASTER_KEY_FILE; else process.env.PB_MASTER_KEY_FILE = old; }
  });
});

describe('changing the master key', () => {
  it('moves the database, its fields, the files and the saved passwords to the new key, and can be run again', () => {
    const dir = tmp(), data = path.join(dir, 'data'), config = path.join(dir, 'config'), oldKey = crypto.randomBytes(32);
    fs.mkdirSync(config); fs.mkdirSync(path.join(data, 'files'), { recursive: true });
    const f = path.join(config, 'master.key'), next = path.join(config, 'master-2027.key'), secrets = path.join(config, 'secrets.pbe');
    fs.writeFileSync(f, `${oldKey.toString('base64')}\n`);
    writeSecrets(oldKey, { PB_SMTP_PASS: 'smtp-pw' }, secrets);
    writeSetupState(config, { pending: false, answers: {}, keyBackedUpAt: '2026-12-01T00:00:00.000Z' });
    fs.writeFileSync(path.join(data, 'files', '1.pbe'), encryptBuffer(oldKey, Buffer.from('a medical')));
    const db = useAuditKey(openDb(data, oldKey), oldKey); seedDefaults(db);
    const pid = Number(db.prepare("INSERT INTO pilots (name, folder) VALUES ('Ann Air', 'ann')").run().lastInsertRowid);
    setProfile(db, oldKey, pid, { phone: '204-555-0100' } as any);
    audit(db, { actorLabel: 'test', action: 'settings.updated' });
    db.close();
    const env = { PB_CONFIG_DIR: config, PB_MASTER_KEY_FILE: f, PB_DATA_DIR: data, PB_BACKUP_DIR: path.join(dir, 'backups') };

    const r = script('rekey', ['--new-key-file', next], env);
    expect(r.code, r.out).toBe(0);
    const newKey = masterKeyFromText(fs.readFileSync(next, 'utf8'))!;
    expect(() => openDb(data, oldKey)).toThrow(/cannot be opened with this master key/);
    const up = useAuditKey(openDb(data, newKey), newKey);
    expect(getProfile(newKey, up.prepare('SELECT * FROM pilots WHERE id = ?').get(pid) as any)).toMatchObject({ phone: '204-555-0100' });
    expect(verifyAuditChain(up)).toMatchObject({ ok: true });
    up.close();
    expect(decryptBuffer(newKey, fs.readFileSync(path.join(data, 'files', '1.pbe'))).toString()).toBe('a medical');
    expect(readSecrets(newKey, secrets)).toEqual({ PB_SMTP_PASS: 'smtp-pw' });
    expect(readSetupState(config)!.keyBackedUpAt).toBeUndefined(); // the vault's copy is the old key's
    // Cut short after the database moved but before the saved passwords did: run again, it finishes.
    writeSecrets(oldKey, { PB_SMTP_PASS: 'smtp-pw' }, secrets);
    const again = script('rekey', ['--new-key-file', next], env);
    expect(again.code, again.out).toBe(0);
    expect(readSecrets(newKey, secrets)).toEqual({ PB_SMTP_PASS: 'smtp-pw' });
    openDb(data, newKey).close();
  }, 180_000);
});
