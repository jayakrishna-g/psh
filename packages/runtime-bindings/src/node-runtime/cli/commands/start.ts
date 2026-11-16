import type { RuntimeCliAdapter } from '../adapter.js';

export async function start(adapter: RuntimeCliAdapter): Promise<string> {
  return await adapter.ensureReady();
}
