import type { RuntimeCliAdapter, RuntimeCliStatus } from '../adapter.js';

export async function status(adapter: RuntimeCliAdapter): Promise<RuntimeCliStatus> {
  return await adapter.status();
}
