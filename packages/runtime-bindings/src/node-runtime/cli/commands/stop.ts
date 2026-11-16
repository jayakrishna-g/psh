import type { RuntimeCliAdapter } from '../adapter.js';

export async function stop(adapter: RuntimeCliAdapter): Promise<void> {
  await adapter.stop();
}
