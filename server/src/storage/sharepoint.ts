// Documents in a SharePoint document library, through Microsoft Graph, as the app itself (app-only).
//
// The app registration holds ONE Graph application permission, Sites.Selected, and is then granted
// "write" on ONE site by a SharePoint or Global administrator. It cannot see any other site, mailbox
// or Teams data in the tenant. Layout in the library:
//   <root>/<Pilot_Folder>/<NN Section>/<id>-<name>
//   <root>/_Offboarded/<Pilot_Folder>/...        (moved there at offboarding; item ids do not change)
// SharePoint keeps every version and the site's retention policy decides how long; this app deletes a document
// only when an admin permanently deletes a person after the keeping period (lib/removal.ts).
import type { GraphCredentials } from '../config.js';
import { appTokenSource } from '../security/oauth.js';
import type { DocumentStore, PutInput, PutResult, RemoteItem } from './types.js';

const SIMPLE_LIMIT = 4 * 1024 * 1024;          // Graph's limit for a single PUT
const CHUNK = 320 * 1024 * 16;                  // 5 MiB, a multiple of 320 KiB as Graph requires

export class GraphError extends Error {
  constructor(message: string, public status: number, public code?: string) { super(message); }
}

export interface SharePointOptions { graph: GraphCredentials; siteId: string; driveId: string; rootFolder: string; encryptFiles: boolean }

export class SharePointStore implements DocumentStore {
  readonly kind = 'sharepoint' as const;
  readonly appEncrypts: boolean;
  private token;
  private base: string;
  constructor(private o: SharePointOptions, private sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))) {
    this.appEncrypts = o.encryptFiles;
    this.token = appTokenSource(o.graph, 'https://graph.microsoft.com/.default');
    this.base = o.graph.graphBase.replace(/\/$/, '');
  }

  private drivePath(segments: string[]) {
    return [this.o.rootFolder, ...segments].filter(Boolean).map(encodeURIComponent).join('/');
  }

  /** One Graph call with retries for throttling (429) and transient failures (5xx), honouring Retry-After. */
  private async call(method: string, url: string, init: { body?: BodyInit; headers?: Record<string, string>; auth?: boolean; expect?: number[] } = {}): Promise<Response> {
    const full = url.startsWith('http') ? url : `${this.base}${url}`;
    for (let attempt = 0; ; attempt++) {
      const headers: Record<string, string> = { ...(init.headers ?? {}) };
      if (init.auth !== false) headers.authorization = `Bearer ${await this.token.get()}`;
      let res: Response;
      try {
        res = await fetch(full, { method, headers, body: init.body, signal: AbortSignal.timeout(120_000), redirect: 'follow' });
      } catch (e) {
        if (attempt >= 4) throw new GraphError(`Could not reach Microsoft Graph: ${(e as Error).message}`, 0);
        await this.sleep(1000 * 2 ** attempt);
        continue;
      }
      if (res.status === 401 && attempt === 0 && init.auth !== false) { this.token.clear(); continue; }
      if ((res.status === 429 || res.status >= 500) && attempt < 4) {
        const ra = Number(res.headers.get('retry-after'));
        await this.sleep(Number.isFinite(ra) && ra > 0 ? Math.min(ra, 120) * 1000 : 1000 * 2 ** attempt);
        continue;
      }
      if (init.expect ? init.expect.includes(res.status) : res.ok) return res;
      const body = (await res.json().catch(() => ({}))) as any;
      throw new GraphError(`Graph ${method} failed (${res.status}): ${body?.error?.message ?? res.statusText}`, res.status, body?.error?.code);
    }
  }

  async put(i: PutInput): Promise<PutResult> {
    const path = this.drivePath([...i.folder, i.filename]);
    const driveUrl = `/drives/${encodeURIComponent(this.o.driveId)}/root:/${path}:`;
    let item: any;
    try {
      if (i.data.length <= SIMPLE_LIMIT) {
        const res = await this.call('PUT', `${driveUrl}/content?@microsoft.graph.conflictBehavior=fail`, {
          body: i.data as unknown as BodyInit, headers: { 'content-type': 'application/octet-stream' },
        });
        item = await res.json();
      } else {
        item = await this.uploadLarge(driveUrl, i.data);
      }
    } catch (e) {
      // A retry after a lost response can find the file already there. Accept it only if it is ours (same size).
      if (e instanceof GraphError && (e.status === 409 || e.code === 'nameAlreadyExists')) {
        const res = await this.call('GET', `${driveUrl}?$select=id,size,webUrl`);
        item = await res.json();
        if (item.size !== i.data.length) throw new GraphError('A different file already exists at that path', 409);
      } else throw e;
    }
    return { ref: item.id, remotePath: decodeURIComponent(path), url: item.webUrl };
  }

  private async uploadLarge(driveUrl: string, data: Buffer) {
    const res = await this.call('POST', `${driveUrl}/createUploadSession`, {
      body: JSON.stringify({ item: { '@microsoft.graph.conflictBehavior': 'fail' } }),
      headers: { 'content-type': 'application/json' },
    });
    const { uploadUrl } = (await res.json()) as { uploadUrl: string };
    let last: any;
    for (let start = 0; start < data.length; start += CHUNK) {
      const end = Math.min(start + CHUNK, data.length);
      // The upload URL is pre-authorised; Graph asks that no Authorization header be sent to it.
      const r = await this.call('PUT', uploadUrl, {
        auth: false, body: data.subarray(start, end) as unknown as BodyInit,
        headers: { 'content-range': `bytes ${start}-${end - 1}/${data.length}`, 'content-length': String(end - start) },
        expect: [200, 201, 202],
      });
      last = await r.json();
    }
    return last;
  }

  async replace(ref: string, data: Buffer): Promise<PutResult> {
    const url = `/drives/${encodeURIComponent(this.o.driveId)}/items/${encodeURIComponent(ref)}`;
    let item: any;
    if (data.length <= SIMPLE_LIMIT) {
      item = await (await this.call('PUT', `${url}/content`, { body: data as unknown as BodyInit, headers: { 'content-type': 'application/octet-stream' } })).json();
    } else {
      const res = await this.call('POST', `${url}/createUploadSession`, { body: JSON.stringify({ item: { '@microsoft.graph.conflictBehavior': 'replace' } }), headers: { 'content-type': 'application/json' } });
      const { uploadUrl } = (await res.json()) as { uploadUrl: string };
      for (let start = 0; start < data.length; start += CHUNK) {
        const end = Math.min(start + CHUNK, data.length);
        const r = await this.call('PUT', uploadUrl, { auth: false, body: data.subarray(start, end) as unknown as BodyInit, headers: { 'content-range': `bytes ${start}-${end - 1}/${data.length}` }, expect: [200, 201, 202] });
        item = await r.json();
      }
    }
    return { ref: item.id ?? ref, url: item.webUrl };
  }

  /** One pass over the whole library with a delta query (SharePoint only supports delta on the drive root). */
  async list(): Promise<Map<string, RemoteItem>> {
    const out = new Map<string, RemoteItem>();
    const prefix = `/drive/root:/${this.o.rootFolder}`;
    let next: string | undefined = `/drives/${encodeURIComponent(this.o.driveId)}/root/delta?$select=id,name,size,file,folder,deleted,parentReference`;
    while (next) {
      const page = (await (await this.call('GET', next)).json()) as any;
      for (const it of page.value ?? []) {
        if (!it.file || it.deleted) continue;
        const parent: string = decodeURIComponent(it.parentReference?.path ?? '').replace(/^\/drives\/[^/]+/, '/drive');
        if (parent !== prefix && !parent.startsWith(prefix + '/')) continue;
        out.set(it.id, { ref: it.id, size: it.size, path: `${parent.slice(prefix.length + 1)}/${it.name}`.replace(/^\//, '') });
      }
      next = page['@odata.nextLink'];
    }
    return out;
  }

  async get(ref: string): Promise<Buffer> {
    const res = await this.call('GET', `/drives/${encodeURIComponent(this.o.driveId)}/items/${encodeURIComponent(ref)}/content`);
    return Buffer.from(await res.arrayBuffer());
  }

  private async ensureFolder(parentPath: string, name: string) {
    const parent = parentPath ? `root:/${parentPath}:` : 'root';
    await this.call('POST', `/drives/${encodeURIComponent(this.o.driveId)}/${parent}/children`, {
      body: JSON.stringify({ name, folder: {}, '@microsoft.graph.conflictBehavior': 'fail' }),
      headers: { 'content-type': 'application/json' },
      expect: [200, 201, 409],
    });
  }

  async archiveFolder(folder: string) {
    const drive = `/drives/${encodeURIComponent(this.o.driveId)}`;
    const src = await this.call('GET', `${drive}/root:/${this.drivePath([folder])}?$select=id`, { expect: [200, 404] });
    if (src.status === 404) return null;                       // nothing was ever uploaded for this pilot
    const { id } = (await src.json()) as { id: string };
    await this.ensureFolder(this.drivePath([]), '_Offboarded');
    const dest = await this.call('GET', `${drive}/root:/${this.drivePath(['_Offboarded'])}?$select=id`);
    const { id: destId } = (await dest.json()) as { id: string };
    await this.call('PATCH', `${drive}/items/${encodeURIComponent(id)}`, {
      body: JSON.stringify({ parentReference: { id: destId }, '@microsoft.graph.conflictBehavior': 'rename' }),
      headers: { 'content-type': 'application/json' },
    });
    return null; // item ids survive a move, so stored refs stay valid
  }

  // Used by the off-site backup copy (lib/offsite.ts) to thin old snapshots, and by a permanent delete after the
  // keeping period (lib/removal.ts). Nothing else removes a binder document. A removed item goes to the site's recycle
  // bin, and the site's own retention policy still applies.
  async removePath(segments: string[]) {
    await this.call('DELETE', `/drives/${encodeURIComponent(this.o.driveId)}/root:/${this.drivePath(segments)}:`, { expect: [204, 404] });
  }
  async removeItem(ref: string) {
    await this.call('DELETE', `/drives/${encodeURIComponent(this.o.driveId)}/items/${encodeURIComponent(ref)}`, { expect: [204, 404] });
  }

  /** Writes a file at <root>/<folder>/<filename>, replacing one already there (SharePoint keeps the old one as a
   *  previous version). Only for the readable records copy (lib/recordsCopy.ts): binder documents never replace. */
  async putReplacing(folder: string[], filename: string, data: Buffer): Promise<PutResult> {
    const path = this.drivePath([...folder, filename]);
    const driveUrl = `/drives/${encodeURIComponent(this.o.driveId)}/root:/${path}:`;
    let item: any;
    if (data.length <= SIMPLE_LIMIT) {
      item = await (await this.call('PUT', `${driveUrl}/content?@microsoft.graph.conflictBehavior=replace`, { body: data as unknown as BodyInit, headers: { 'content-type': 'application/octet-stream' } })).json();
    } else {
      const res = await this.call('POST', `${driveUrl}/createUploadSession`, { body: JSON.stringify({ item: { '@microsoft.graph.conflictBehavior': 'replace' } }), headers: { 'content-type': 'application/json' } });
      const { uploadUrl } = (await res.json()) as { uploadUrl: string };
      for (let start = 0; start < data.length; start += CHUNK) {
        const end = Math.min(start + CHUNK, data.length);
        const r = await this.call('PUT', uploadUrl, { auth: false, body: data.subarray(start, end) as unknown as BodyInit, headers: { 'content-range': `bytes ${start}-${end - 1}/${data.length}` }, expect: [200, 201, 202] });
        item = await r.json();
      }
    }
    return { ref: item.id, remotePath: decodeURIComponent(path), url: item.webUrl };
  }

  /** Who the root folder is shared with, as SharePoint reports it, to warn when it reaches more than the office.
   *  wide: shared with everyone in the company, or by an "anyone" or company-wide link.
   *  null when SharePoint does not let this app see the sharing (then it is checked by hand). */
  async sharing(): Promise<{ who: string[]; wide: string[] } | null> {
    const drive = `/drives/${encodeURIComponent(this.o.driveId)}`;
    const at = this.o.rootFolder ? `${drive}/root:/${this.drivePath([])}:/permissions` : `${drive}/root/permissions`;
    let res: Response;
    try { res = await this.call('GET', at, { expect: [200, 403, 404] }); } catch { return null; }
    if (res.status !== 200) return null;
    const perms = (((await res.json()) as any).value ?? []) as any[];
    const who: string[] = [];
    const wide: string[] = [];
    for (const p of perms) {
      const scope: string | undefined = p.link?.scope;
      const g = p.grantedToV2 ?? p.grantedTo ?? {};
      const names: { name: string; login?: string }[] = [];
      if (g.siteGroup) names.push({ name: g.siteGroup.displayName ?? 'a site group', login: g.siteGroup.loginName });
      if (g.group) names.push({ name: g.group.displayName ?? 'a group', login: g.group.email });
      if (g.user) names.push({ name: g.user.displayName ?? g.user.email ?? 'a person', login: g.user.email });
      if (g.siteUser) names.push({ name: g.siteUser.displayName ?? 'a person', login: g.siteUser.loginName });
      for (const x of p.grantedToIdentitiesV2 ?? p.grantedToIdentities ?? []) {
        const u = x.siteUser ?? x.user ?? x.group ?? x.siteGroup;
        if (u) names.push({ name: u.displayName ?? u.email ?? 'someone', login: u.loginName ?? u.email });
      }
      if (scope === 'anonymous') wide.push('a link anyone can open');
      else if (scope === 'organization') wide.push('a link everyone in the company can open');
      for (const n of names) {
        const label = `${n.name}${p.roles?.length ? ` (${p.roles.join(', ')})` : ''}`;
        if (!who.includes(label)) who.push(label);
        if (/spo-grid-all-users|c:0\(\.s\|true|c:0-\.f\|rolemanager\|/i.test(n.login ?? '') || /^everyone\b/i.test(n.name)) wide.push(n.name);
      }
    }
    return { who, wide: [...new Set(wide)] };
  }

  async check() {
    try {
      const site = (await (await this.call('GET', `/sites/${encodeURIComponent(this.o.siteId)}?$select=id,displayName,webUrl`)).json()) as any;
      const drive = (await (await this.call('GET', `/drives/${encodeURIComponent(this.o.driveId)}?$select=id,name,quota`)).json()) as any;
      return { ok: true, detail: `SharePoint site "${site.displayName}", library "${drive.name}"${drive.quota?.remaining != null ? `, ${(drive.quota.remaining / 1e9).toFixed(1)} GB free` : ''}` };
    } catch (e) {
      return { ok: false, detail: (e as Error).message };
    }
  }
}
