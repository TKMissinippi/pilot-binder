// Finds the SharePoint site and document library IDs to put in pilot-binder.env.
// Needs only the PB_GRAPH_* settings, and the site must already be granted to the app (Sites.Selected, see INSTALL.md).
//   npm run find-sharepoint -- --site "https://company.sharepoint.com/sites/FlightOps"
import { appTokenSource } from '../security/oauth.js';

const arg = (n: string) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : undefined; };
const site = arg('site');
const env = (k: string) => process.env[k] || undefined;
if (!site || !env('PB_GRAPH_TENANT_ID') || !env('PB_GRAPH_CLIENT_ID')) {
  console.error('Usage: npm run find-sharepoint -- --site "https://<tenant>.sharepoint.com/sites/<name>" (with PB_GRAPH_* set)');
  process.exit(1);
}
const base = env('PB_GRAPH_BASE') ?? 'https://graph.microsoft.com/v1.0';
const tokens = appTokenSource({
  tenantId: env('PB_GRAPH_TENANT_ID')!, clientId: env('PB_GRAPH_CLIENT_ID')!, clientSecret: env('PB_GRAPH_CLIENT_SECRET'),
  certPath: env('PB_GRAPH_CERT_KEY_FILE'), certThumbprint: env('PB_GRAPH_CERT_THUMBPRINT'), authorityHost: env('PB_GRAPH_AUTHORITY') ?? 'https://login.microsoftonline.com',
}, `${new URL(base).origin}/.default`);
async function get(path: string) {
  const r = await fetch(`${base}${path}`, { headers: { authorization: `Bearer ${await tokens.get()}` } });
  const body = await r.json() as any;
  if (!r.ok) throw new Error(`${r.status} ${body?.error?.code ?? ''}: ${body?.error?.message ?? ''}`);
  return body;
}
try {
  const u = new URL(site);
  const s = await get(`/sites/${u.hostname}:${u.pathname.replace(/\/$/, '') || '/'}`);
  console.log(`Site: ${s.displayName}\nPB_SHAREPOINT_SITE_ID=${s.id}\n`);
  const d = await get(`/sites/${s.id}/drives`);
  for (const x of d.value) console.log(`Library "${x.name}"\nPB_SHAREPOINT_DRIVE_ID=${x.id}\n`);
  console.log('Copy the two lines for the library you chose into pilot-binder.env, then run: npm run check-storage -- --write-test');
} catch (e) {
  console.error(`Could not read the site: ${(e as Error).message}`);
  console.error('A 403 usually means the site has not been granted to the app yet (Sites.Selected).');
  process.exit(2);
}
