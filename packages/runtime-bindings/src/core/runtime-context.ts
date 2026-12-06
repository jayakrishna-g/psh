import type { RuntimeClientIdentity } from './client-identity.js';

export type RuntimeProcessContext = {
  fetchImpl?: typeof fetch;
  clientIdentity?: RuntimeClientIdentity;
  authToken?: string | null;
  authTokensByUrl?: Map<string, string>;
};

/**
 * Process-wide registry key shared by every physical copy of runtime-bindings
 * loaded into the same JavaScript realm. This keeps compatibility shims from
 * recreating split identity/auth state during mixed-package upgrades.
 */
const RUNTIME_PROCESS_CONTEXT_KEY = Symbol.for(
  'dev.cairnly.runtime-bindings.process-context.v1',
);

export function runtimeProcessContext(): RuntimeProcessContext {
  const existing = Reflect.get(
    globalThis,
    RUNTIME_PROCESS_CONTEXT_KEY,
  ) as RuntimeProcessContext | undefined;
  if (existing) return existing;

  const created: RuntimeProcessContext = {};
  Reflect.set(globalThis, RUNTIME_PROCESS_CONTEXT_KEY, created);
  return created;
}
