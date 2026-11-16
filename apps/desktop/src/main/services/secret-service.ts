import { desktopHttp } from '../net/desktop-fetch.js';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

export type SecretsPointer = {
  version?: number;
  secretsUrl?: string;
  encryptionKey?: string;
  keyEncoding?: 'base64' | 'base64url' | 'hex' | 'utf8';
};

export type EncryptedSecretPayload = {
  version?: number;
  algorithm: 'aes-256-gcm';
  iv: string;
  tag: string;
  ciphertext: string;
};

export type SecretValues = Record<string, string | undefined> & {
  gitlab_update_token?: string;
  gitlabUpdateToken?: string;
};

type SecretServiceDeps = {
  configPath?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  payloadCache?: SecretPayloadCache;
  cacheTtlMs?: number;
  now?: () => number;
};

export const DEFAULT_SECRET_FETCH_TIMEOUT_MS = 10_000;
export const DEFAULT_SECRET_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export type SecretPayloadCacheEntry = {
  secretsUrl: string;
  fetchedAt: number;
  payload: EncryptedSecretPayload;
};

export type SecretPayloadCache = {
  get(): SecretPayloadCacheEntry | null | undefined;
  set(entry: SecretPayloadCacheEntry): void;
  delete?(): void;
};

function decodeBase64Url(value: string): Buffer {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=');
  return Buffer.from(padded, 'base64');
}

function decodeKey(value: string, encoding: SecretsPointer['keyEncoding'] = 'base64'): Buffer {
  if (encoding === 'base64' || encoding === 'base64url') return decodeBase64Url(value);
  return Buffer.from(value, encoding);
}

function decodeEncryptedField(value: string): Buffer {
  return decodeBase64Url(value);
}

function normalizeSecretValue(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null;
}

export function packagedSecretsPath(resourcesPath = process.resourcesPath): string {
  return join(resourcesPath, 'app-secrets.json');
}

export async function readSecretsPointer(
  configPath = packagedSecretsPath(),
): Promise<SecretsPointer | null> {
  try {
    return JSON.parse(await readFile(configPath, 'utf8')) as SecretsPointer;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export function decryptSecrets(
  encrypted: EncryptedSecretPayload,
  encryptionKey: string,
  keyEncoding: SecretsPointer['keyEncoding'] = 'base64',
): SecretValues {
  if (encrypted.algorithm !== 'aes-256-gcm') {
    throw new Error(`Unsupported secrets algorithm: ${encrypted.algorithm}`);
  }

  const key = decodeKey(encryptionKey, keyEncoding);
  if (key.length !== 32) {
    throw new Error(`Secrets key must be 32 bytes for aes-256-gcm, got ${key.length}`);
  }

  const decipher = createDecipheriv('aes-256-gcm', key, decodeEncryptedField(encrypted.iv));
  decipher.setAuthTag(decodeEncryptedField(encrypted.tag));
  const plaintext = Buffer.concat([
    decipher.update(decodeEncryptedField(encrypted.ciphertext)),
    decipher.final(),
  ]);
  return JSON.parse(plaintext.toString('utf8')) as SecretValues;
}

export function encryptSecrets(
  secrets: SecretValues,
  encryptionKey: string,
  options: {
    keyEncoding?: SecretsPointer['keyEncoding'];
    iv?: Buffer;
  } = {},
): EncryptedSecretPayload {
  const key = decodeKey(encryptionKey, options.keyEncoding ?? 'base64');
  if (key.length !== 32) {
    throw new Error(`Secrets key must be 32 bytes for aes-256-gcm, got ${key.length}`);
  }
  const iv = options.iv ?? randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([
    cipher.update(Buffer.from(`${JSON.stringify(secrets)}\n`, 'utf8')),
    cipher.final(),
  ]);
  return {
    version: 1,
    algorithm: 'aes-256-gcm',
    iv: iv.toString('base64url'),
    tag: cipher.getAuthTag().toString('base64url'),
    ciphertext: ciphertext.toString('base64url'),
  };
}

export class SecretService {
  private readonly configPath: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly payloadCache: SecretPayloadCache | null;
  private readonly cacheTtlMs: number;
  private readonly now: () => number;
  private cachedSecrets: Promise<SecretValues | null> | null = null;

  constructor(deps: SecretServiceDeps = {}) {
    this.configPath = deps.configPath ?? packagedSecretsPath();
    this.fetchImpl = deps.fetch ?? desktopHttp;
    this.timeoutMs = typeof deps.timeoutMs === 'number' && Number.isFinite(deps.timeoutMs) && deps.timeoutMs > 0
      ? deps.timeoutMs
      : DEFAULT_SECRET_FETCH_TIMEOUT_MS;
    this.payloadCache = deps.payloadCache ?? null;
    this.cacheTtlMs = typeof deps.cacheTtlMs === 'number' && Number.isFinite(deps.cacheTtlMs) && deps.cacheTtlMs > 0
      ? deps.cacheTtlMs
      : DEFAULT_SECRET_CACHE_TTL_MS;
    this.now = deps.now ?? Date.now;
  }

  async getGitLabUpdateToken(): Promise<string | null> {
    const secrets = await this.getSecrets();
    return normalizeSecretValue(secrets?.gitlab_update_token) ??
      normalizeSecretValue(secrets?.gitlabUpdateToken);
  }

  async getSecrets(): Promise<SecretValues | null> {
    if (!this.cachedSecrets) {
      this.cachedSecrets = this.loadSecrets().catch((error) => {
        this.cachedSecrets = null;
        throw error;
      });
    }
    return await this.cachedSecrets;
  }

  private async loadSecrets(): Promise<SecretValues | null> {
    const pointer = await readSecretsPointer(this.configPath);
    if (!pointer?.secretsUrl || !pointer.encryptionKey) return null;

    try {
      const encrypted = await this.fetchEncryptedSecrets(pointer.secretsUrl);
      const secrets = decryptSecrets(encrypted, pointer.encryptionKey, pointer.keyEncoding ?? 'base64');
      this.writeCachedPayload(pointer.secretsUrl, encrypted);
      return secrets;
    } catch (fetchError) {
      const cached = this.readCachedPayload(pointer.secretsUrl);
      if (cached) {
        try {
          return decryptSecrets(cached, pointer.encryptionKey, pointer.keyEncoding ?? 'base64');
        } catch {
          this.payloadCache?.delete?.();
        }
      }
      throw fetchError;
    }
  }

  private async fetchEncryptedSecrets(secretsUrl: string): Promise<EncryptedSecretPayload> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
    let response: Response;
    try {
      response = await this.fetchImpl(secretsUrl, {
        headers: {
          Accept: 'application/json',
          'Cache-Control': 'no-cache',
        },
        signal: controller.signal,
      });
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') {
        throw new Error(`Secrets fetch timed out after ${this.timeoutMs}ms`);
      }
      throw error;
    } finally {
      clearTimeout(timeout);
    }
    if (!response.ok) {
      throw new Error(`Secrets fetch failed: HTTP ${response.status} ${response.statusText}`);
    }

    return await response.json() as EncryptedSecretPayload;
  }

  private readCachedPayload(secretsUrl: string): EncryptedSecretPayload | null {
    let cached: SecretPayloadCacheEntry | null | undefined;
    try {
      cached = this.payloadCache?.get();
    } catch {
      return null;
    }
    if (!cached || cached.secretsUrl !== secretsUrl) return null;
    if (!isEncryptedSecretPayload(cached.payload)) return null;
    if (!Number.isFinite(cached.fetchedAt)) return null;
    if (this.now() - cached.fetchedAt > this.cacheTtlMs) return null;
    return cached.payload;
  }

  private writeCachedPayload(secretsUrl: string, payload: EncryptedSecretPayload): void {
    if (!this.payloadCache) return;
    try {
      this.payloadCache.set({
        secretsUrl,
        fetchedAt: this.now(),
        payload,
      });
    } catch {
      // Cache writes are best-effort; fresh remote secrets should still be usable.
    }
  }
}

function isEncryptedSecretPayload(value: unknown): value is EncryptedSecretPayload {
  if (!value || typeof value !== 'object') return false;
  const payload = value as Partial<EncryptedSecretPayload>;
  return payload.algorithm === 'aes-256-gcm'
    && typeof payload.iv === 'string'
    && typeof payload.tag === 'string'
    && typeof payload.ciphertext === 'string';
}
