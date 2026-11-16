import { existsSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

function moduleDirFromUrlOrCommonJs(metaUrl: unknown): string {
  if (typeof metaUrl === 'string' && metaUrl) return dirname(fileURLToPath(metaUrl));
  if (typeof __dirname === 'string') return __dirname;
  if (typeof __filename === 'string') return dirname(__filename);
  throw new Error('Unable to resolve module location');
}

export function packageRootFromModuleUrl(metaUrl: string | undefined): string {
  const moduleDir = moduleDirFromUrlOrCommonJs(metaUrl);
  for (let dir = moduleDir; dir && dir !== dirname(dir); dir = dirname(dir)) {
    if (existsSync(join(dir, 'package.json'))) return dir;
    const leaf = basename(dir);
    if (leaf === 'src' || leaf === 'dist') return dirname(dir);
  }
  return moduleDir;
}
