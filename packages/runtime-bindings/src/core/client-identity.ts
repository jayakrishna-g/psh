import { runtimeProcessContext } from './runtime-context.js';

export type RuntimeClientIdentity = {
  name: string;
  version: string;
  variant: string;
};

function envValue(key: string): string | undefined {
  const maybeProcess = globalThis as typeof globalThis & {
    process?: { env?: Record<string, string | undefined> };
  };
  return maybeProcess.process?.env?.[key];
}

function runtimeIdentity(): RuntimeClientIdentity {
  const context = runtimeProcessContext();
  if (!context.clientIdentity) {
    context.clientIdentity = {
      name: envValue('PSH_CLIENT_NAME') || 'psh-client',
      version: envValue('PSH_CLIENT_VERSION') || '0.1.0',
      variant: envValue('PSH_CLIENT_VARIANT') || envValue('PSH_VARIANT') || 'prod',
    };
  }
  return context.clientIdentity;
}

export function configureRuntimeClientIdentity(next: Partial<RuntimeClientIdentity>): void {
  const current = runtimeIdentity();
  runtimeProcessContext().clientIdentity = {
    name: next.name || current.name,
    version: next.version || current.version,
    variant: next.variant || current.variant,
  };
}

export function runtimeClientIdentity(): RuntimeClientIdentity {
  return runtimeIdentity();
}
