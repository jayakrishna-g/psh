import { readFile } from 'node:fs/promises';
import { stripComponentsForManagedTool } from './archive-layout.js';
import { MANAGED_TOOL_NAMES, isManagedToolName, type ManagedToolName } from './inventory.js';
import type { ToolchainProvider, ToolchainProviderInstallContext } from './install-orchestrator.js';

export type ManagedToolLockFile = {
  [K in ManagedToolName]?: { version: string; tag?: string };
};

type RawLockFile = {
  [key: string]: { version?: unknown; tag?: unknown; platforms?: unknown } | unknown;
};

export async function loadManagedToolLockFile(path: string): Promise<ManagedToolLockFile> {
  return parseManagedToolLockFile(JSON.parse(await readFile(path, 'utf8')) as unknown);
}

export function parseManagedToolLockFile(raw: unknown): ManagedToolLockFile {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Managed tool lock file must be an object.');
  }
  const parsed = raw as RawLockFile;
  const out: ManagedToolLockFile = {};
  for (const key of Object.keys(parsed)) {
    if (key.startsWith('$')) continue;
    if (!isManagedToolName(key)) continue;
    const entry = parsed[key];
    if (!entry || typeof entry !== 'object') continue;
    const version = (entry as Record<string, unknown>).version;
    if (typeof version !== 'string') continue;
    const tag = (entry as Record<string, unknown>).tag;
    out[key] = { version, tag: typeof tag === 'string' ? tag : undefined };
  }
  return out;
}

export function buildManagedToolProvidersFromLock(
  lock: ManagedToolLockFile,
  names: ManagedToolName[] = [...MANAGED_TOOL_NAMES],
): ToolchainProvider[] {
  const providers: ToolchainProvider[] = [];
  for (const name of names) {
    const entry = lock[name];
    if (!entry) continue;
    providers.push(createManagedToolProvider(name, entry.version));
  }
  return providers;
}

export function createManagedToolProvider(name: ManagedToolName, version: string): ToolchainProvider {
  return {
    name,
    version,
    async install({ downloader, signal, onProgress, target }: ToolchainProviderInstallContext) {
      const result = await downloader.ensure({
        name,
        version,
        signal,
        onProgress,
        stripComponents: stripComponentsForManagedTool(name, target),
      });
      return result.status;
    },
  };
}

