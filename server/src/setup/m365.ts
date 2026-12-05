// Microsoft 365 setup, done for IT by the setup wizard:
//
//   1. An administrator signs in with a device code (they open microsoft.com/devicelogin on any computer and type
//      the code). The sign-in uses Microsoft's own "Microsoft Graph Command Line Tools" app, the same one
//      Connect-MgGraph uses, so nothing has to be registered first. They approve the permissions below, which a
//      Global Administrator (or Privileged Role Administrator) must do: there is no way around that, by design.
//      PB_SETUP_CLIENT_ID can name another public client app if the company has blocked that one.
//   2. With that sign-in the wizard creates the two app registrations from docs/INSTALL.md (sign-in, and storage
//      with Sites.Selected), gives each a certificate made on this server (the private key never leaves it, and
//      there is no client secret to expire), and grants admin consent.
//   3. The admin picks the SharePoint site and library; the wizard grants the storage app write access to that
//      one site, which needs a SharePoint Administrator who is also a member of the site.
//
// The administrator's token is kept in memory for the setup session only. It is never written to disk or
// returned to the browser. Email permission (Mail.Send for one mailbox) cannot be granted through Graph: the
// wizard fills in the Exchange Online PowerShell for IT to paste, then tests it (see exchangeScript).
import { OAuthError } from '../security/oauth.js';

export const GRAPH_APP_ID = '00000003-0000-0000-c000-000000000000';
/** Microsoft Graph Command Line Tools: a Microsoft first-party public client available in every tenant. */
export const DEFAULT_SETUP_CLIENT_ID = '14d82eec-204b-4c2f-b7e8-296a70dab67e';
export const SETUP_SCOPES = [
  'https://graph.microsoft.com/Application.ReadWrite.All',
  'https://graph.microsoft.com/AppRoleAssignment.ReadWrite.All',
  'https://graph.microsoft.com/DelegatedPermissionGrant.ReadWrite.All',
  'https://graph.microsoft.com/Sites.FullControl.All',
  'https://graph.microsoft.com/User.Read',
  'offline_access',
];

export interface M365Endpoints { authorityHost: string; graphBase: string; clientId: string }
export const defaultEndpoints = (): M365Endpoints => ({
  authorityHost: process.env.PB_GRAPH_AUTHORITY ?? 'https://login.microsoftonline.com',
  graphBase: process.env.PB_GRAPH_BASE ?? 'https://graph.microsoft.com/v1.0',
  clientId: process.env.PB_SETUP_CLIENT_ID || DEFAULT_SETUP_CLIENT_ID,
});

export interface DeviceCode { userCode: string; verificationUri: string; expiresAt: number; interval: number; deviceCode: string; message: string }

async function form(url: string, params: Record<string, string>) {
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(params), signal: AbortSignal.timeout(30_000) });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as any };
}

/** Explains the Entra errors people actually meet during setup, in words IT can act on. */
export function explainAadError(code: string | undefined, description = ''): string {
  const d = description.split('\n')[0].replace(/Trace ID:.*$/s, '').trim();
  if (/AADSTS50105|AADSTS65001/.test(d)) return 'The permissions have not been approved yet. Sign in as a Global Administrator (or Privileged Role Administrator) and tick "Consent on behalf of your organization".';
  if (/AADSTS53003|AADSTS50199|AADSTS530033/.test(d)) return 'A Conditional Access policy blocked this sign-in (often a rule that blocks device code sign-in). Ask the Entra admin to allow it for this one sign-in, or use "Enter the details myself".';
  if (/AADSTS7000112|AADSTS500014/.test(d)) return 'The Microsoft Graph Command Line Tools app is disabled in this tenant. Use "Enter the details myself", or set PB_SETUP_CLIENT_ID to an app the company allows.';
  if (code === 'access_denied') return 'The sign-in was cancelled or the permissions were declined.';
  if (code === 'expired_token') return 'The code expired before anyone signed in. Start again.';
  return d || code || 'Microsoft sign-in failed.';
}

export async function startDeviceCode(ep: M365Endpoints): Promise<DeviceCode> {
  const r = await form(`${ep.authorityHost}/organizations/oauth2/v2.0/devicecode`, { client_id: ep.clientId, scope: SETUP_SCOPES.join(' ') });
  if (r.status !== 200) throw new Error(explainAadError(r.body.error, r.body.error_description));
  return {
    userCode: r.body.user_code, verificationUri: r.body.verification_uri, deviceCode: r.body.device_code,
    expiresAt: Date.now() + Number(r.body.expires_in ?? 900) * 1000, interval: Number(r.body.interval ?? 5), message: r.body.message ?? '',
  };
}

export interface AdminToken { accessToken: string; refreshToken?: string; expiresAt: number; tenantId: string }

/** One poll. 'pending' while nobody has signed in yet. */
export async function pollDeviceCode(ep: M365Endpoints, dc: DeviceCode): Promise<{ state: 'pending' } | { state: 'done'; token: AdminToken }> {
  const r = await form(`${ep.authorityHost}/organizations/oauth2/v2.0/token`, { grant_type: 'urn:ietf:params:oauth:grant-type:device_code', client_id: ep.clientId, device_code: dc.deviceCode });
  if (r.status === 200) return { state: 'done', token: toToken(r.body) };
  if (r.body.error === 'authorization_pending' || r.body.error === 'slow_down') return { state: 'pending' };
  throw new OAuthError(explainAadError(r.body.error, r.body.error_description), r.status, r.body.error);
}

function toToken(b: any): AdminToken {
  const claims = JSON.parse(Buffer.from(String(b.access_token).split('.')[1] ?? '', 'base64url').toString() || '{}');
  return { accessToken: b.access_token, refreshToken: b.refresh_token, expiresAt: Date.now() + (Number(b.expires_in ?? 3600) - 120) * 1000, tenantId: claims.tid ?? '' };
}

export class GraphCallError extends Error { constructor(message: string, public status: number, public code?: string) { super(message); } }

/** Graph calls made as the signed-in administrator. */
export class AdminGraph {
  constructor(private ep: M365Endpoints, private token: AdminToken, private sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))) {}
  get tenantId() { return this.token.tenantId; }

  private async accessToken() {
    if (Date.now() < this.token.expiresAt || !this.token.refreshToken) return this.token.accessToken;
    const r = await form(`${this.ep.authorityHost}/${this.token.tenantId || 'organizations'}/oauth2/v2.0/token`, { grant_type: 'refresh_token', client_id: this.ep.clientId, refresh_token: this.token.refreshToken, scope: SETUP_SCOPES.join(' ') });
    if (r.status !== 200) throw new Error('The Microsoft sign-in for setup has expired. Sign in again.');
    this.token = toToken(r.body);
    return this.token.accessToken;
  }

  async call<T = any>(method: string, path: string, body?: unknown, opts: { retryNotFound?: boolean } = {}): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const res = await fetch(`${this.ep.graphBase}${path}`, {
        method, signal: AbortSignal.timeout(60_000),
        headers: { authorization: `Bearer ${await this.accessToken()}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ConsistencyLevel: 'eventual' },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      if (res.status === 204) return undefined as T;
      const data = (await res.json().catch(() => ({}))) as any;
      if (res.ok) return data as T;
      // Objects Entra has only just created take a little while to be visible everywhere.
      const transient = res.status === 429 || res.status >= 500 || (opts.retryNotFound && (res.status === 404 || res.status === 400));
      if (transient && attempt < 8) { await this.sleep(Math.min(30_000, Number(res.headers.get('retry-after')) * 1000 || 2_000 * 2 ** Math.min(attempt, 3))); continue; }
      throw new GraphCallError(`${method} ${path.split('?')[0]}: ${res.status} ${data?.error?.code ?? ''} ${data?.error?.message ?? ''}`.trim(), res.status, data?.error?.code);
    }
  }

  async whoAmI() {
    const me = await this.call<{ displayName: string; userPrincipalName: string }>('GET', '/me?$select=displayName,userPrincipalName');
    const org = await this.call<{ value: { id: string; displayName: string; verifiedDomains: { name: string; isDefault: boolean }[] }[] }>('GET', '/organization?$select=id,displayName,verifiedDomains');
    const o = org.value[0];
    return { name: me.displayName, upn: me.userPrincipalName, tenantId: o?.id ?? this.tenantId, tenantName: o?.displayName ?? '', domains: (o?.verifiedDomains ?? []).map((d) => d.name), defaultDomain: o?.verifiedDomains.find((d) => d.isDefault)?.name };
  }

  /** Microsoft Graph's own service principal in this tenant, with the ids of its permissions. */
  async graphPrincipal() {
    const sp = await this.call<{ id: string; appRoles: { id: string; value: string }[]; oauth2PermissionScopes: { id: string; value: string }[] }>('GET', `/servicePrincipals(appId='${GRAPH_APP_ID}')?$select=id,appRoles,oauth2PermissionScopes`);
    const role = (v: string) => { const r = sp.appRoles.find((x) => x.value === v); if (!r) throw new Error(`Graph permission ${v} not found`); return r.id; };
    const scope = (v: string) => { const r = sp.oauth2PermissionScopes.find((x) => x.value === v); if (!r) throw new Error(`Graph permission ${v} not found`); return r.id; };
    return { id: sp.id, role, scope };
  }

  /** Finds the app registration by its exact name (a re-run of setup reuses it) or creates it. */
  async upsertApplication(def: Record<string, any> & { displayName: string }): Promise<{ id: string; appId: string; created: boolean }> {
    const found = await this.call<{ value: { id: string; appId: string }[] }>('GET', `/applications?$filter=displayName eq '${def.displayName.replace(/'/g, "''")}'&$select=id,appId`);
    if (found.value.length > 1) throw new Error(`There are ${found.value.length} app registrations called "${def.displayName}". Delete the extra ones in Entra, then try again.`);
    if (found.value[0]) {
      await this.call('PATCH', `/applications/${found.value[0].id}`, def, { retryNotFound: true });
      return { ...found.value[0], created: false };
    }
    const app = await this.call<{ id: string; appId: string }>('POST', '/applications', def);
    return { id: app.id, appId: app.appId, created: true };
  }

  async ensureServicePrincipal(appId: string): Promise<string> {
    try { return (await this.call<{ id: string }>('GET', `/servicePrincipals(appId='${appId}')?$select=id`)).id; }
    catch (e) { if (!(e instanceof GraphCallError && e.status === 404)) throw e; }
    return (await this.call<{ id: string }>('POST', '/servicePrincipals', { appId }, { retryNotFound: true })).id;
  }

  /** Admin consent for delegated permissions (for everyone in the organisation). */
  async grantDelegated(clientSpId: string, resourceSpId: string, scope: string) {
    const have = await this.call<{ value: { id: string; scope: string }[] }>('GET', `/oauth2PermissionGrants?$filter=clientId eq '${clientSpId}' and resourceId eq '${resourceSpId}' and consentType eq 'AllPrincipals'`);
    if (have.value[0]) {
      const want = new Set([...have.value[0].scope.split(' '), ...scope.split(' ')].filter(Boolean));
      await this.call('PATCH', `/oauth2PermissionGrants/${have.value[0].id}`, { scope: [...want].join(' ') });
    } else {
      await this.call('POST', '/oauth2PermissionGrants', { clientId: clientSpId, consentType: 'AllPrincipals', resourceId: resourceSpId, scope }, { retryNotFound: true });
    }
  }

  /** Admin consent for an application permission. */
  async grantAppRole(spId: string, resourceSpId: string, appRoleId: string) {
    const have = await this.call<{ value: { appRoleId: string; resourceId: string }[] }>('GET', `/servicePrincipals/${spId}/appRoleAssignments`, undefined, { retryNotFound: true });
    if (have.value.some((a) => a.appRoleId === appRoleId && a.resourceId === resourceSpId)) return;
    await this.call('POST', `/servicePrincipals/${spId}/appRoleAssignments`, { principalId: spId, resourceId: resourceSpId, appRoleId }, { retryNotFound: true });
  }

  async searchSites(q: string) {
    const r = await this.call<{ value: { id: string; displayName: string; webUrl: string }[] }>('GET', `/sites?search=${encodeURIComponent(q || '*')}&$select=id,displayName,webUrl&$top=30`);
    return r.value.filter((s) => s.webUrl && !/\/personal\//.test(s.webUrl)).map((s) => ({ id: s.id, name: s.displayName, url: s.webUrl }));
  }

  async siteByUrl(url: string) {
    const u = new URL(url);
    const s = await this.call<{ id: string; displayName: string; webUrl: string }>('GET', `/sites/${u.hostname}:${u.pathname.replace(/\/$/, '') || '/'}?$select=id,displayName,webUrl`);
    return { id: s.id, name: s.displayName, url: s.webUrl };
  }

  async libraries(siteId: string) {
    const r = await this.call<{ value: { id: string; name: string; webUrl: string; driveType: string }[] }>('GET', `/sites/${siteId}/drives?$select=id,name,webUrl,driveType`);
    return r.value.filter((d) => d.driveType === 'documentLibrary').map((d) => ({ id: d.id, name: d.name, url: d.webUrl }));
  }

  /** Gives the storage app write access to one site (Sites.Selected). */
  async grantSite(siteId: string, appId: string, displayName: string) {
    const have = await this.call<{ value: { roles: string[]; grantedToIdentitiesV2?: { application?: { id: string } }[]; grantedToIdentities?: { application?: { id: string } }[] }[] }>('GET', `/sites/${siteId}/permissions`);
    const mine = have.value.find((p) => [...(p.grantedToIdentitiesV2 ?? []), ...(p.grantedToIdentities ?? [])].some((g) => g.application?.id === appId));
    if (mine && mine.roles.some((r) => r === 'write' || r === 'owner' || r === 'fullcontrol')) return 'already';
    await this.call('POST', `/sites/${siteId}/permissions`, { roles: ['write'], grantedToIdentities: [{ application: { id: appId, displayName } }] });
    return 'granted';
  }
}

// --- What the two app registrations look like -----------------------------------------------------------------

export interface CertCredential { derBase64: string; thumbprint: string; notAfter: Date }
const keyCredential = (c: CertCredential, what: string) => ({
  type: 'AsymmetricX509Cert', usage: 'Verify', key: c.derBase64, displayName: `CN=Pilot Binder ${what}`,
  endDateTime: c.notAfter.toISOString(),
});

export function signInAppDefinition(o: { name: string; redirectUri: string; cert: CertCredential; scopeIds: { openid: string; profile: string; email: string } }) {
  return {
    displayName: o.name,
    signInAudience: 'AzureADMyOrg',
    notes: 'Pilot Binder: sign-in with Microsoft work accounts. Created by the Pilot Binder setup wizard.',
    web: { redirectUris: [o.redirectUri], implicitGrantSettings: { enableIdTokenIssuance: false, enableAccessTokenIssuance: false } },
    requiredResourceAccess: [{ resourceAppId: GRAPH_APP_ID, resourceAccess: [o.scopeIds.openid, o.scopeIds.profile, o.scopeIds.email].map((id) => ({ id, type: 'Scope' })) }],
    keyCredentials: [keyCredential(o.cert, 'sign-in')],
  };
}

export function storageAppDefinition(o: { name: string; cert: CertCredential; sitesSelectedId: string }) {
  return {
    displayName: o.name,
    signInAudience: 'AzureADMyOrg',
    notes: 'Pilot Binder: documents in one SharePoint site (Sites.Selected) and email from one mailbox. Created by the Pilot Binder setup wizard.',
    requiredResourceAccess: [{ resourceAppId: GRAPH_APP_ID, resourceAccess: [{ id: o.sitesSelectedId, type: 'Role' }] }],
    keyCredentials: [keyCredential(o.cert, 'storage')],
  };
}

/** The Exchange Online PowerShell that lets the storage app send as one mailbox only (RBAC for Applications). */
export function exchangeScript(o: { storageAppId: string; storageSpId: string; mailbox: string; someoneElse?: string; appName: string }) {
  const other = o.someoneElse ?? `someone.else@${o.mailbox.split('@')[1] ?? 'example.ca'}`;
  return [
    '# Run in PowerShell as an Exchange administrator. Needs the ExchangeOnlineManagement module:',
    '#   Install-Module ExchangeOnlineManagement -Scope CurrentUser',
    'Connect-ExchangeOnline',
    `New-ServicePrincipal -AppId ${o.storageAppId} -ObjectId ${o.storageSpId} -DisplayName "${o.appName}"`,
    `New-ManagementScope -Name "Pilot Binder mailbox" -RecipientRestrictionFilter "PrimarySmtpAddress -eq '${o.mailbox}'"`,
    `New-ManagementRoleAssignment -App ${o.storageAppId} -Role "Application Mail.Send" -CustomResourceScope "Pilot Binder mailbox"`,
    '# Check: InScope must be True for the binder mailbox and False for anyone else.',
    `Test-ServicePrincipalAuthorization -Identity "${o.appName}" -Resource ${o.mailbox} | Format-Table`,
    `Test-ServicePrincipalAuthorization -Identity "${o.appName}" -Resource ${other} | Format-Table`,
  ].join('\n');
}
