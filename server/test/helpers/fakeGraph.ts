// A small in-memory stand-in for the parts of Microsoft Graph and the Entra token endpoint the binder uses.
// It lets the SharePoint store, retries, upload sessions and the reconcile be tested without a tenant.
import http from 'node:http';
import crypto from 'node:crypto';
import type { AddressInfo } from 'node:net';

interface Item { id: string; name: string; parent: string; folder: boolean; data?: Buffer; versions: number }

export async function startFakeGraph() {
  const items = new Map<string, Item>();
  const sessions = new Map<string, { path: string; chunks: Buffer[]; total: number; replaceId?: string }>();
  const state = { tokenRequests: 0, failNext429: 0, down: false, lastTokenBody: '' as string, requests: [] as string[], mail: [] as { from: string; message: any }[], mailboxes: new Set(['binder@contoso.ca']), mailDenied: false, rejectNextMailToken: false, deleted: [] as string[], permissions: null as null | number | any[] };
  const root: Item = { id: 'root', name: 'root', parent: '', folder: true, versions: 1 };
  items.set('root', root);

  const pathOf = (it: Item): string => (it.id === 'root' ? '' : `${pathOf(items.get(it.parent)!)}/${it.name}`).replace(/^\//, '');
  const byPath = (p: string) => [...items.values()].find((i) => pathOf(i) === p);
  const ensureFolders = (segments: string[]) => {
    let parent = root;
    for (const s of segments) {
      let f = [...items.values()].find((i) => i.parent === parent.id && i.name === s);
      if (!f) { f = { id: crypto.randomUUID(), name: s, parent: parent.id, folder: true, versions: 1 }; items.set(f.id, f); }
      parent = f;
    }
    return parent;
  };
  const view = (it: Item) => ({
    id: it.id, name: it.name, size: it.data?.length ?? 0, webUrl: `https://contoso.sharepoint.com/sites/binder/${encodeURI(pathOf(it))}`,
    ...(it.folder ? { folder: {} } : { file: {} }),
    parentReference: { path: `/drives/drive1/root:${items.get(it.parent) && it.parent !== 'root' ? '/' + pathOf(items.get(it.parent)!) : ''}` },
  });

  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks);
    const url = new URL(req.url!, 'http://x');
    const p = decodeURIComponent(url.pathname);
    state.requests.push(`${req.method} ${p}`);
    const json = (status: number, v: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(v)); };

    if (p.endsWith('/oauth2/v2.0/token')) {
      state.tokenRequests++;
      state.lastTokenBody = body.toString();
      return json(200, { access_token: `tok${state.tokenRequests}`, expires_in: 3600, token_type: 'Bearer' });
    }
    if (state.down) return json(503, { error: { message: 'Service unavailable' } });
    if (state.failNext429 > 0) { state.failNext429--; res.writeHead(429, { 'retry-after': '1' }); return res.end(); }
    if (p.startsWith('/upload/')) {
      const s = sessions.get(p.slice(8))!;
      if (req.headers.authorization) return json(400, { error: { message: 'No auth header expected on upload URL' } });
      s.chunks.push(body);
      const got = s.chunks.reduce((n, c) => n + c.length, 0);
      if (got < s.total) return json(202, { nextExpectedRanges: [`${got}-`] });
      let it: Item;
      if (s.replaceId) { it = items.get(s.replaceId)!; it.data = Buffer.concat(s.chunks); it.versions++; }
      else {
        const segs = s.path.split('/');
        const parent = ensureFolders(segs.slice(0, -1));
        it = { id: crypto.randomUUID(), name: segs.at(-1)!, parent: parent.id, folder: false, data: Buffer.concat(s.chunks), versions: 1 };
        items.set(it.id, it);
      }
      return json(201, view(it));
    }
    if (!req.headers.authorization?.startsWith('Bearer tok')) return json(401, { error: { message: 'no token' } });

    let m: RegExpMatchArray | null;
    if ((m = p.match(/^\/v1\.0\/users\/([^/]+)\/sendMail$/)) && req.method === 'POST') {
      if (state.rejectNextMailToken) { state.rejectNextMailToken = false; return json(401, { error: { code: 'InvalidAuthenticationToken', message: 'Access token has expired.' } }); }
      if (state.mailDenied) return json(403, { error: { code: 'ErrorAccessDenied', message: 'Access is denied. Check credentials and try again.' } });
      if (!state.mailboxes.has(m[1])) return json(404, { error: { code: 'ErrorInvalidUser', message: `The requested user '${m[1]}' is invalid.` } });
      state.mail.push({ from: m[1], ...JSON.parse(body.toString()) });
      res.writeHead(202); return res.end();
    }
    if ((m = p.match(/^\/v1\.0\/sites\/([^/]+)$/))) return json(200, { id: m[1], displayName: 'Pilot Binder', webUrl: 'https://contoso.sharepoint.com/sites/binder' });
    if (p === '/v1.0/drives/drive1' ) return json(200, { id: 'drive1', name: 'Documents', quota: { remaining: 5e11 } });
    if (p === '/v1.0/drives/drive1/root/delta') {
      return json(200, { value: [...items.values()].filter((i) => i.id !== 'root').map(view) });
    }
    if ((m = p.match(/^\/v1\.0\/drives\/drive1\/(?:root:\/(.+):|root)\/permissions$/)) && req.method === 'GET') {
      // state.permissions: a list to answer with, or an HTTP status (403 when the app may not see the sharing).
      if (typeof state.permissions === 'number') return json(state.permissions, { error: { code: 'accessDenied', message: 'denied' } });
      if (m[1] && !byPath(m[1])) return json(404, { error: { code: 'itemNotFound', message: 'not found' } });
      return json(200, { value: state.permissions ?? [] });
    }
    if ((m = p.match(/^\/v1\.0\/drives\/drive1\/root:\/(.+):\/content$/)) && req.method === 'PUT') {
      const there = byPath(m[1]);
      if (there && url.searchParams.get('@microsoft.graph.conflictBehavior') === 'replace') { there.data = body; there.versions++; return json(200, view(there)); }
      if (there) return json(409, { error: { code: 'nameAlreadyExists', message: 'exists' } });
      const segs = m[1].split('/');
      const parent = ensureFolders(segs.slice(0, -1));
      const it: Item = { id: crypto.randomUUID(), name: segs.at(-1)!, parent: parent.id, folder: false, data: body, versions: 1 };
      items.set(it.id, it);
      return json(201, view(it));
    }
    if ((m = p.match(/^\/v1\.0\/drives\/drive1\/root:\/(.+):\/createUploadSession$/))) {
      if (byPath(m[1])) return json(409, { error: { code: 'nameAlreadyExists', message: 'exists' } });
      const sid = crypto.randomUUID();
      sessions.set(sid, { path: m[1], chunks: [], total: 0 });
      // total is learned from the first content-range
      const addr = server.address() as AddressInfo;
      const s = sessions.get(sid)!;
      Object.defineProperty(s, 'total', { get: () => Number(lastRangeTotal.get(sid) ?? Infinity) });
      return json(200, { uploadUrl: `http://127.0.0.1:${addr.port}/upload/${sid}` });
    }
    if ((m = p.match(/^\/v1\.0\/drives\/drive1\/items\/([^/]+)\/createUploadSession$/))) {
      const sid = crypto.randomUUID();
      const s = { path: '', chunks: [] as Buffer[], total: 0, replaceId: m[1] };
      Object.defineProperty(s, 'total', { get: () => Number(lastRangeTotal.get(sid) ?? Infinity) });
      sessions.set(sid, s);
      const addr = server.address() as AddressInfo;
      return json(200, { uploadUrl: `http://127.0.0.1:${addr.port}/upload/${sid}` });
    }
    if ((m = p.match(/^\/v1\.0\/drives\/drive1\/root:\/(.+?):?$/)) && req.method === 'GET') {
      const it = byPath(m[1].replace(/:$/, ''));
      return it ? json(200, view(it)) : json(404, { error: { code: 'itemNotFound', message: 'not found' } });
    }
    if ((m = p.match(/^\/v1\.0\/drives\/drive1\/(?:root:\/(.+):|root)\/children$/)) && req.method === 'POST') {
      const parent = m[1] ? byPath(m[1]) ?? ensureFolders(m[1].split('/')) : root;
      const { name } = JSON.parse(body.toString());
      if ([...items.values()].some((i) => i.parent === parent.id && i.name === name)) return json(409, { error: { code: 'nameAlreadyExists', message: 'exists' } });
      const f: Item = { id: crypto.randomUUID(), name, parent: parent.id, folder: true, versions: 1 };
      items.set(f.id, f);
      return json(201, view(f));
    }
    if ((m = p.match(/^\/v1\.0\/drives\/drive1\/items\/([^/]+)\/content$/))) {
      const it = items.get(m[1]);
      if (!it) return json(404, { error: { code: 'itemNotFound', message: 'not found' } });
      if (req.method === 'PUT') { it.data = body; it.versions++; return json(200, view(it)); }
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      return res.end(it.data);
    }
    if ((m = p.match(/^\/v1\.0\/drives\/drive1\/items\/([^/]+)$/)) && req.method === 'PATCH') {
      const it = items.get(m[1]);
      if (!it) return json(404, { error: { code: 'itemNotFound', message: 'not found' } });
      it.parent = JSON.parse(body.toString()).parentReference.id;
      return json(200, view(it));
    }
    if (req.method === 'DELETE' && ((m = p.match(/^\/v1\.0\/drives\/drive1\/items\/([^/]+)$/)) || (m = p.match(/^\/v1\.0\/drives\/drive1\/root:\/(.+?):?$/)))) {
      const it = p.includes('/items/') ? items.get(m[1]) : byPath(m[1].replace(/:$/, ''));
      if (!it) return json(404, { error: { code: 'itemNotFound', message: 'not found' } });
      const label = pathOf(it) || it.id;
      const gone = (x: Item): boolean => x.id === it.id || (x.parent !== '' && x.parent !== 'root' && items.has(x.parent) && gone(items.get(x.parent)!));
      for (const x of [...items.values()].filter((x) => x.id !== 'root' && gone(x))) items.delete(x.id);
      state.deleted.push(label);
      res.writeHead(204); return res.end();
    }
    json(404, { error: { code: 'notImplemented', message: `${req.method} ${p}` } });
  });
  const lastRangeTotal = new Map<string, number>();
  server.prependListener('request', (req) => {
    const m = req.url?.match(/^\/upload\/([^/?]+)/);
    const cr = req.headers['content-range'];
    if (m && typeof cr === 'string') lastRangeTotal.set(m[1], Number(cr.split('/')[1]));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;
  return {
    base, items, state, pathOf, byPath,
    close: () => new Promise<void>((r) => server.close(() => r())),
    options: (over: Partial<{ encryptFiles: boolean }> = {}) => ({
      graph: { tenantId: 'tenant1', clientId: 'app1', clientSecret: 'secret', authorityHost: base, graphBase: `${base}/v1.0` },
      siteId: 'site1', driveId: 'drive1', rootFolder: 'Pilot Binders', encryptFiles: over.encryptFiles ?? false,
    }),
  };
}
