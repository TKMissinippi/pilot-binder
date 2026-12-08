// A readable copy of every binder, for days when the app is down: once a month (and on demand) each pilot's
// audit pack PDF, with their documents, is written to PB_BINDER_EXPORT_DIR, a folder away from this server (a
// share on another machine, or a folder synced to SharePoint or OneDrive). A Transport Canada inspector, or the
// operator, can then be shown any pilot's records without the app, its database or the master key.
//
//   <exportDir>/<YYYY-MM>/<Pilot_Folder>.pdf        active pilots
//   <exportDir>/<YYYY-MM>/_Offboarded/<folder>.pdf  offboarded pilots (kept for audits)
//   <exportDir>/<YYYY-MM>/README.txt                what this is and when it was made
//
// These PDFs are NOT encrypted (that is the point), so the folder must be as restricted as the binders
// themselves. The last 3 months are kept.
import fs from 'node:fs';
import path from 'node:path';
import type { AppContext } from '../context.js';
import { buildAuditPack } from './auditpack.js';
import { breathe } from './pace.js';
import { makePolicy, type Actor } from '../security/permissions.js';

const SYSTEM: Actor = { id: 0, role: 'admin', roles: ['admin'], fleets: [], pilotId: null, name: 'Pilot Binder (monthly export)' };

export async function exportBinders(ctx: Pick<AppContext, 'db' | 'docs'> & { policy?: AppContext['policy'] }, dir: string, month: string, keepMonths = 3) {
  // The command-line export has no app context: documents are checked with the same rules (as an admin).
  const full = { ...ctx, policy: ctx.policy ?? makePolicy(ctx.db) } as AppContext;
  const dest = path.join(dir, month);
  const tmp = path.join(dir, `.${month}.part`);
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.mkdirSync(path.join(tmp, '_Offboarded'), { recursive: true });
  const pilots = ctx.db.prepare('SELECT id, name, folder, status FROM pilots ORDER BY name').all() as { id: number; name: string; folder: string; status: string }[];
  let bytes = 0;
  const failed: string[] = [];
  for (const p of pilots) {
    await breathe();
    try {
      const pdf = await buildAuditPack(full, p.id, { withDocuments: true, generatedBy: SYSTEM.name, actor: SYSTEM, history: true });
      const file = path.join(tmp, p.status === 'active' ? '' : '_Offboarded', `${p.folder.replace(/[^\w.-]+/g, '_')}.pdf`);
      fs.writeFileSync(file, pdf, { mode: 0o600 });
      bytes += pdf.length;
    } catch (e) { failed.push(`${p.name}: ${(e as Error).message}`); }
  }
  fs.writeFileSync(path.join(tmp, 'README.txt'), [
    `Pilot Binder: readable copy of every binder, made ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC.`,
    'One PDF per pilot, laid out like the binder: contents, then each section with every record, its history and approvals, and the documents themselves.',
    'For use when the Pilot Binder app is not available. The live binders in the app are the official record.',
    'Personal information: keep this folder restricted. Copies older than 3 months are removed automatically.',
    failed.length ? `\nNot exported (see the server log): ${failed.join('; ')}` : '',
  ].join('\r\n'));
  fs.rmSync(dest, { recursive: true, force: true });
  fs.renameSync(tmp, dest);
  // Keep the newest few months.
  const months = fs.readdirSync(dir).filter((n) => /^\d{4}-\d{2}$/.test(n)).sort();
  for (const m of months.slice(0, Math.max(0, months.length - keepMonths))) fs.rmSync(path.join(dir, m), { recursive: true, force: true });
  return { month, pilots: pilots.length - failed.length, failed, bytes, dir: dest };
}
