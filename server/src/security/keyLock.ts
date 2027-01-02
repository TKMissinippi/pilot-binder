// The master key's file, locked to this Windows server (IT security review, Dec 2026: "don't keep the master key
// unprotected on the same disk"). Windows' own data protection (DPAPI, for the machine) encrypts it with a secret
// Windows keeps for this installation: master.key copied off the server, or found in a backup of its files, opens
// nothing. On the server itself the folder's permissions still decide who can read it (administrators, SYSTEM and the
// service), and BitLocker covers the whole disk being taken.
//
// The locked file can't bring the data back on another computer. The copies in the vault and the safe do that, so the
// key is only locked once someone has confirmed a copy is stored: by the setup wizard, by the installer after an
// upgrade that runs, or by `pb.cmd protect-key`.
//
// Node.js has no call for DPAPI, so Windows PowerShell (part of Windows Server) makes it: the same call pb.ps1 and
// update.ps1 use. The key goes through its input and output, never the command line.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { writeFileAtomic } from '../setup/configfiles.js';

const PREFIX = 'windows-locked:';

export interface Locker { protect(b: Buffer): Buffer; unprotect(b: Buffer): Buffer }

function dpapi(verb: 'Protect' | 'Unprotect', data: Buffer): Buffer {
  const exe = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = `$ErrorActionPreference = 'Stop'; Add-Type -AssemblyName System.Security; `
    + `$b = [Convert]::FromBase64String([Console]::In.ReadLine()); `
    + `[Console]::Out.Write([Convert]::ToBase64String([Security.Cryptography.ProtectedData]::${verb}($b, $null, 'LocalMachine')))`;
  const r = spawnSync(exe, ['-NoProfile', '-NonInteractive', '-Command', script], { input: `${data.toString('base64')}\r\n`, encoding: 'utf8', windowsHide: true, timeout: 60_000 });
  if (r.error) throw new Error(`Windows PowerShell could not be started (${r.error.message}).`);
  const out = r.stdout.trim();
  if (r.status !== 0 || !out) throw new Error((r.stderr || `exit code ${r.status}`).replace(/\s+/g, ' ').trim().slice(0, 300));
  return Buffer.from(out, 'base64');
}
const windows: Locker = { protect: (b) => dpapi('Protect', b), unprotect: (b) => dpapi('Unprotect', b) };

export const canLock = () => process.platform === 'win32';
const lockedPart = (text: string) => text.split(/\r?\n/).map((l) => l.trim()).find((l) => l.startsWith(PREFIX))?.slice(PREFIX.length);
export const isLockedText = (text: string) => lockedPart(text) !== undefined;
export const isLockedFile = (file: string) => { try { return isLockedText(fs.readFileSync(file, 'utf8')); } catch { return false; } };

/** The 32-byte key in a locked file's text. */
export function unlockText(text: string, by: Locker = windows): Buffer {
  if (by === windows && !canLock()) throw new Error('This master key file is locked to the Windows server it came from and opens nowhere else. Use the copy from the password vault.');
  let key: Buffer;
  try { key = by.unprotect(Buffer.from(lockedPart(text) ?? '', 'base64')); }
  catch (e) { throw new Error(`The master key file could not be unlocked. If it came from another server (or Windows was installed again), put the copy from the password vault in its place, then run .\\pb.cmd protect-key. Windows said: ${(e as Error).message}`); }
  if (key.length !== 32) throw new Error('The master key file is locked, but what is in it is not a master key.');
  return key;
}

/** Locks the key's file. It is written only after the locked form has been opened again and gives the same key. */
export function lockKeyFile(file: string, key: Buffer, by: Locker = windows) {
  const text = '# PTR master key, locked to this server by Windows. A copy of this file opens nothing anywhere else.\r\n'
    + '# The copies to keep are the one in the password vault and the sealed one offline (docs\\DISASTER-RECOVERY.md).\r\n'
    + `${PREFIX}${by.protect(key).toString('base64')}\r\n`;
  if (!unlockText(text, by).equals(key)) throw new Error('Windows did not give the same key back, so the file was left as it was.');
  writeFileAtomic(file, text);
}

/** What goes in the vault: the key itself, with a few lines saying what it is. */
export const keyCopyText = (key: Buffer, server: string) =>
  `PTR master key for ${server} (${new Date().toISOString().slice(0, 10)})\r\n`
  + 'Keep this in the company password vault, and a sealed copy offline. Never email it.\r\n'
  + 'Without it, the database, the server copy of documents and every backup are unreadable.\r\n\r\n'
  + `${key.toString('base64')}\r\n`;
