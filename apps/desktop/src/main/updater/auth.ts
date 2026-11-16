import { readFile } from 'node:fs/promises';
import type { OutgoingHttpHeaders } from 'node:http';
import { join } from 'node:path';
import { SecretService, packagedSecretsPath, type SecretPayloadCache } from '../services/secret-service.js';

export type UpdateAuthConfig = {
  provider?: string;
  host?: string;
  projectId?: string;
  token?: string;
  channel?: string;
};

export type UpdaterRequestHeaderTarget = {
  requestHeaders: OutgoingHttpHeaders | null;
};

export type ApplyUpdateAuthResult =
  | { configured: true; headerNames: string[] }
  | {
      configured: false;
      reason: 'missing_config' | 'not_gitlab' | 'missing_token' | 'secret_error';
      errorMessage?: string;
    };

export type ApplyPackagedGitLabUpdateAuthOptions = {
  configPath?: string;
  secretService?: Pick<SecretService, 'getGitLabUpdateToken'>;
  secretsConfigPath?: string;
  secretPayloadCache?: SecretPayloadCache;
};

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

export function parseUpdateAuthConfig(raw: string): UpdateAuthConfig {
  return {
    provider: readTopLevelScalar(raw, 'provider'),
    host: readTopLevelScalar(raw, 'host'),
    projectId: readTopLevelScalar(raw, 'projectId'),
    token: readTopLevelScalar(raw, 'token'),
    channel: readTopLevelScalar(raw, 'channel'),
  };
}

export function gitLabAuthHeaders(token: string): OutgoingHttpHeaders {
  if (/^Bearer\s+/i.test(token)) {
    return { authorization: token };
  }
  return { 'PRIVATE-TOKEN': token };
}

export function applyUpdateAuthHeaders(
  updater: UpdaterRequestHeaderTarget,
  config: UpdateAuthConfig,
): ApplyUpdateAuthResult {
  if (config.provider !== 'gitlab') {
    return { configured: false, reason: 'not_gitlab' };
  }
  if (!config.token) {
    return { configured: false, reason: 'missing_token' };
  }

  const authHeaders = gitLabAuthHeaders(config.token);
  updater.requestHeaders = {
    ...(updater.requestHeaders ?? {}),
    ...authHeaders,
  };
  return { configured: true, headerNames: Object.keys(authHeaders) };
}

export function packagedUpdateConfigPath(resourcesPath = process.resourcesPath): string {
  return join(resourcesPath, 'app-update.yml');
}

export async function readPackagedUpdateConfig(
  configPath = packagedUpdateConfigPath(),
): Promise<UpdateAuthConfig | null> {
  try {
    return parseUpdateAuthConfig(await readFile(configPath, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export function applyPackagedGitLabUpdateAuth(
  updater: UpdaterRequestHeaderTarget,
  options: ApplyPackagedGitLabUpdateAuthOptions | string = {},
): Promise<ApplyUpdateAuthResult> {
  return applyPackagedGitLabUpdateAuthAsync(updater, options);
}

async function applyPackagedGitLabUpdateAuthAsync(
  updater: UpdaterRequestHeaderTarget,
  options: ApplyPackagedGitLabUpdateAuthOptions | string = {},
): Promise<ApplyUpdateAuthResult> {
  const configPath = typeof options === 'string'
    ? options
    : options.configPath ?? packagedUpdateConfigPath();
  const config = await readPackagedUpdateConfig(configPath);
  if (config?.token) {
    return applyUpdateAuthHeaders(updater, { provider: 'gitlab', token: config.token });
  }

  try {
    const secretService = typeof options === 'string' || !options.secretService
      ? new SecretService({
          configPath: typeof options === 'string'
            ? packagedSecretsPath()
            : options.secretsConfigPath ?? packagedSecretsPath(),
          payloadCache: typeof options === 'string' ? undefined : options.secretPayloadCache,
        })
      : options.secretService;
    const token = await secretService.getGitLabUpdateToken();
    if (!token) {
      return { configured: false, reason: config ? 'missing_token' : 'missing_config' };
    }
    return applyUpdateAuthHeaders(updater, { provider: 'gitlab', token });
  } catch (error) {
    return {
      configured: false,
      reason: 'secret_error',
      errorMessage: error instanceof Error ? error.message : String(error),
    };
  }
}
