import type { RuntimeCliAdapter, RuntimeBootstrapOptions, RuntimeCliTestHooks } from '../runtime-cli.js';
import { createLocalRuntimeCliAdapter } from '../runtime-cli.js';

export type RuntimeService = RuntimeCliAdapter;

export function createRuntimeService(
  options: RuntimeBootstrapOptions = {},
  testHooks: RuntimeCliTestHooks = {},
): RuntimeService {
  return createLocalRuntimeCliAdapter(options, testHooks);
}
