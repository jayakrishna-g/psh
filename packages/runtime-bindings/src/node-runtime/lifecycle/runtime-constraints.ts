import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { packageRootFromModuleUrl } from '../package-root.js';

// safecmd + shfmt (the shell-command parser) are core runtime dependencies,
// not a lazy group: shell checks fail closed without them, and SSH remotes
// never run this lazy installer.
export type RuntimeLazyDependencyGroup = 'document-tools';

const RUNTIME_CONSTRAINTS_FILE_NAME = 'runtime-constraints.txt';
const RUNTIME_MINIMAL_CONSTRAINTS_FILE_NAME = 'runtime-constraints-minimal.txt';
const RUNTIME_LAZY_CONSTRAINTS_FILE_NAMES: Record<RuntimeLazyDependencyGroup, string> = {
  'document-tools': 'runtime-constraints-lazy-document-tools.txt',
};
const RUNTIME_LAZY_CONSTRAINTS_ENV_KEYS: Record<RuntimeLazyDependencyGroup, string> = {
  'document-tools': 'CAIRNLY_RUNTIME_LAZY_DOCUMENT_TOOLS_CONSTRAINTS_FILE',
};

function firstExistingFile(candidates: Array<string | null | undefined>): string | null {
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return null;
}

function runtimeBootstrapFile(fileName: string, explicitEnvKey?: string): string | null {
  const explicit = explicitEnvKey ? process.env[explicitEnvKey] : undefined;
  if (explicit && existsSync(explicit)) return explicit;

  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  const packageRoot = packageRootFromModuleUrl(import.meta.url);
  return firstExistingFile([
    resourcesPath ? join(resourcesPath, 'runtime-bootstrap', fileName) : null,
    join(packageRoot, 'scripts', 'runtime-bootstrap', fileName),
  ]);
}

export function runtimeConstraintsFile(): string | null {
  const explicit = process.env.CAIRNLY_RUNTIME_CONSTRAINTS_FILE;
  if (explicit && existsSync(explicit)) return explicit;

  return runtimeBootstrapFile(RUNTIME_CONSTRAINTS_FILE_NAME);
}

export function runtimeMinimalConstraintsFile(): string | null {
  return runtimeBootstrapFile(RUNTIME_MINIMAL_CONSTRAINTS_FILE_NAME, 'CAIRNLY_RUNTIME_MINIMAL_CONSTRAINTS_FILE');
}

export function runtimeLazyDependencyConstraintsFile(group: RuntimeLazyDependencyGroup): string | null {
  return runtimeBootstrapFile(
    RUNTIME_LAZY_CONSTRAINTS_FILE_NAMES[group],
    RUNTIME_LAZY_CONSTRAINTS_ENV_KEYS[group],
  );
}

export function runtimeLazyDependencyGroups(): RuntimeLazyDependencyGroup[] {
  return ['document-tools'];
}
