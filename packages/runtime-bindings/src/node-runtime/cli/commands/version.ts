import type { RuntimeCliAdapter, RuntimeCliInvokeResult } from '../adapter.js';

export async function version(adapter: RuntimeCliAdapter): Promise<RuntimeCliInvokeResult> {
  return await adapter.invoke(['--version']);
}
