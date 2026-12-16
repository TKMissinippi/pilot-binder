// Encrypted files on the server's own disk:
//   <dataDir>/files/<Pilot_Folder>/<NN Section>/<id>-<name>.pbe
// Used for development, for tests, and as a fallback if SharePoint is not approved. Contents are always
// AES-256-GCM encrypted by the app, so a copied file or a stolen disk shows nothing without the master key.
import fs from 'node:fs';
import path from 'node:path';
import type { DocumentStore, PutInput, PutResult, RemoteItem } from './types.js';

export class LocalStore implements DocumentStore {
  readonly kind = 'local' as const;
  readonly appEncrypts = true;
  private root: string;
  constructor(dataDir: string) {
    this.root = path.resolve(dataDir, 'files');
    fs.mkdirSync(this.root, { recursive: true });
  }
  private resolve(rel: string) {
    const abs = path.resolve(this.root, rel);
    if (!abs.startsWith(this.root + path.sep)) throw new Error('Bad storage path');
    return abs;
  }
  async put(i: PutInput): Promise<PutResult> {
    const rel = path.join(...i.folder, `${i.filename}.pbe`);
    const abs = this.resolve(rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, i.data, { mode: 0o600, flag: 'wx' }); // never overwrite: a document is immutable once stored
    return { ref: rel, remotePath: rel };
  }
  async get(ref: string): Promise<Buffer> {
    return fs.readFileSync(this.resolve(ref));
  }
  async archiveFolder(folder: string) {
    const from = this.resolve(folder);
    // Offboarded before, reinstated and offboarded again: the earlier archive keeps its folder and this one gets
    // "Name (2)", as SharePoint does (conflictBehavior rename). Without it the second move failed.
    let name = folder;
    for (let n = 2; fs.existsSync(this.resolve(path.join('_Offboarded', name))); n++) name = `${folder} (${n})`;
    const to = this.resolve(path.join('_Offboarded', name));
    if (fs.existsSync(from)) {
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.renameSync(from, to);
    }
    // Files archived the first time already carry their _Offboarded path and are left as they are.
    return (ref: string) => (ref.startsWith(`_Offboarded${path.sep}`) ? ref : path.join('_Offboarded', name, path.relative(folder, ref)));
  }
  async replace(ref: string, data: Buffer) {
    fs.writeFileSync(this.resolve(ref), data, { mode: 0o600 });
    return { ref, remotePath: ref };
  }
  async list() {
    const out = new Map<string, RemoteItem>();
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const abs = path.join(dir, e.name);
        if (e.isDirectory()) walk(abs);
        else if (e.name.endsWith('.pbe')) {
          const ref = path.relative(this.root, abs);
          out.set(ref, { ref, size: fs.statSync(abs).size, path: ref });
        }
      }
    };
    walk(this.root);
    return out;
  }
  async removeItem(ref: string) {
    fs.rmSync(this.resolve(ref), { force: true });
  }
  async removePath(segments: string[]) {
    fs.rmSync(this.resolve(path.join(...segments)), { recursive: true, force: true });
  }
  async check() {
    const probe = path.join(this.root, '.write-test');
    fs.writeFileSync(probe, 'ok');
    fs.rmSync(probe);
    return { ok: true, detail: `Local encrypted store at ${this.root}` };
  }
}
