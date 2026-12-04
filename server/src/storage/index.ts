import type { Config } from '../config.js';
import { LocalStore } from './local.js';
import { SharePointStore } from './sharepoint.js';
import type { DocumentStore } from './types.js';

export function makeStore(cfg: Config): DocumentStore {
  if (cfg.storage.kind === 'sharepoint') return new SharePointStore(cfg.storage);
  return new LocalStore(cfg.dataDir);
}
export type { DocumentStore } from './types.js';
