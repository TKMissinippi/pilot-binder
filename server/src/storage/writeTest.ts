// Writes a small file through a store and reads it back: the setup wizard's write test and the full health check.
import type { DocumentStore } from './types.js';

/** The file keeps one name, so the test leaves one file behind however often it runs. A store never writes over
 *  a file that is already there (put), so when the file from an earlier test comes back, it is written over on
 *  purpose (replace) and read again. */
export async function writeAndReadBack(store: DocumentStore, filename: string, label: string): Promise<{ ok: boolean; remotePath?: string }> {
  const body = Buffer.from(`${label} ${new Date().toISOString()}\n`);
  const r = await store.put({ folder: ['_healthcheck'], filename, data: body, mime: 'text/plain' });
  let back = await store.get(r.ref);
  if (!back.equals(body)) {
    const again = await store.replace(r.ref, body);
    back = await store.get(again.ref);
  }
  return { ok: back.equals(body), remotePath: r.remotePath };
}
