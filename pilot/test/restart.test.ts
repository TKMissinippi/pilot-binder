// While the server restarts, reads are tried again on their own; changes are never repeated.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { fetchRetrying, api, RESTARTING } from '../src/api';

const resp = (status: number, body: unknown = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
afterEach(() => vi.unstubAllGlobals());

describe('server restarting', () => {
  it('retries a read through 502s and a dropped connection, then succeeds', async () => {
    const f = vi.fn().mockResolvedValueOnce(resp(502)).mockRejectedValueOnce(new TypeError('Failed to fetch')).mockResolvedValueOnce(resp(200, { ok: 1 }));
    vi.stubGlobal('fetch', f);
    const r = await fetchRetrying('/api/x', { method: 'GET' }, [0, 0, 0]);
    expect(r.status).toBe(200);
    expect(f).toHaveBeenCalledTimes(3);
  });

  it('never repeats a change, and says the binder is restarting', async () => {
    const f = vi.fn().mockResolvedValue(new Response('<html>502</html>', { status: 502, headers: { 'content-type': 'text/html' } }));
    vi.stubGlobal('fetch', f);
    await expect(api.post('/my/submit', {})).rejects.toThrow(RESTARTING);
    expect(f).toHaveBeenCalledTimes(1);
  });

  it('gives up on a read after its last try with the plain message', async () => {
    const f = vi.fn().mockResolvedValue(resp(503));
    vi.stubGlobal('fetch', f);
    const r = await fetchRetrying('/api/x', { method: 'GET' }, [0, 0]);
    expect(r.status).toBe(503);
    expect(f).toHaveBeenCalledTimes(3);
  });
});
