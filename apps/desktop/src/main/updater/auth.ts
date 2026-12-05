import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * The fields of the packaged `app-update.yml` the desktop reads itself.
 *
 * electron-updater reads the whole file; the desktop only needs the channel
 * (to pick the updater channel policy) and, for the VS Code extension
 * downloader, the legacy GitLab package-registry fields. Release builds write
 * a GitHub Releases or gateway feed and carry no token, so the updater sends
 * no auth headers of its own.
 */
export type PackagedUpdateConfig = {
  provider?: string;
  owner?: string;
  repo?: string;
  host?: string;
  projectId?: string;
  token?: string;
  channel?: string;
};

const PACKAGED_UPDATE_CONFIG_KEYS = ['provider', 'owner', 'repo', 'host', 'projectId', 'token', 'channel'] as const;

function stripInlineComment(value: string): string {
  const trimmed = value.trim();
  if (trimmed.startsWith('"') || trimmed.startsWith("'")) return trimmed;
  const commentAt = trimmed.search(/\s#/);
  return commentAt >= 0 ? trimmed.slice(0, commentAt).trim() : trimmed;
}

function unquoteYamlScalar(value: string): string {
  const trimmed = stripInlineComment(value);
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function readTopLevelScalar(raw: string, key: string): string | undefined {
  const pattern = new RegExp(`^${key}\\s*:\\s*(.*)$`);
  for (const line of raw.split(/\r?\n/)) {
    const match = pattern.exec(line.trim());
    if (!match) continue;
    const value = unquoteYamlScalar(match[1]);
    return value.length > 0 ? value : undefined;
  }
  return undefined;
}

export function parsePackagedUpdateConfig(raw: string): PackagedUpdateConfig {
  const config: PackagedUpdateConfig = {};
  for (const key of PACKAGED_UPDATE_CONFIG_KEYS) {
    const value = readTopLevelScalar(raw, key);
    if (value !== undefined) config[key] = value;
  }
  return config;
}

/**
 * Auth headers for a GitLab package-registry download. Only the VS Code
 * extension downloader still uses this; the desktop updater sends none.
 */
export function gitLabAuthHeaders(token: string): Record<string, string> {
  if (/^Bearer\s+/i.test(token)) {
    return { authorization: token };
  }
  return { 'PRIVATE-TOKEN': token };
}

export function packagedUpdateConfigPath(resourcesPath = process.resourcesPath): string {
  return join(resourcesPath, 'app-update.yml');
}

export async function readPackagedUpdateConfig(
  configPath = packagedUpdateConfigPath(),
): Promise<PackagedUpdateConfig | null> {
  try {
    return parsePackagedUpdateConfig(await readFile(configPath, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}
