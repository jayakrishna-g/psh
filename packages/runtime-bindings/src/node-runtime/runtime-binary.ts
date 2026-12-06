import { httpFetch } from '../core/http.js';
import { RUNTIME_ARTIFACT_HEADERS } from './runtime-artifact-headers.js';
import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { z } from 'zod';

import { packageRootFromModuleUrl } from './package-root.js';
import { variant } from './variant.js';

export const RUNTIME_BINARY_ENV_VAR = 'CAIRNLY_RUNTIME_BINARY';
export const RUNTIME_BINARY_DIR_NAME = 'runtime-bin';
export const RUNTIME_BINARY_MANIFEST_NAME = 'manifest.json';

export type RuntimeBinarySource = 'explicit' | 'env' | 'package';

export type RuntimeBinaryManifestEntry = {
  path: string;
  url?: string;
  sha256?: string;
  size?: number;
  installModel?: unknown;
};

export type RuntimeBinaryInstallCapabilities = {
  offline: boolean;
  bundledDependencyGroups: string[];
};

export type RuntimeBinaryManifest = {
  schemaVersion?: number;
  builder?: string;
  channel?: string;
  runtimeVersion?: string;
  runtimePackageVersion?: string;
  packageVersion?: string;
  installModel?: unknown;
  artifactManifest?: string;
  platforms?: Record<string, string | RuntimeBinaryManifestEntry>;
};

const runtimeBinaryManifestEntrySchema = z.object({
  path: z.string().trim().min(1),
  url: z.string().trim().min(1).optional(),
  sha256: z.string().trim().min(1).optional(),
  size: z.number().int().nonnegative().optional(),
  installModel: z.unknown().optional(),
}).passthrough();

const runtimeBinaryManifestSchema = z.object({
  schemaVersion: z.number().int().positive().optional(),
  builder: z.string().trim().min(1).optional(),
  channel: z.string().trim().min(1).optional(),
  runtimeVersion: z.string().trim().min(1).optional(),
  runtimePackageVersion: z.string().trim().min(1).optional(),
  packageVersion: z.string().trim().min(1).optional(),
  installModel: z.unknown().optional(),
  artifactManifest: z.string().trim().min(1).optional(),
  platforms: z.record(z.union([
    z.string().trim().min(1),
    runtimeBinaryManifestEntrySchema,
  ])).optional(),
}).passthrough();

const canonicalRuntimeBinaryManifestSchema = runtimeBinaryManifestSchema.extend({
  schemaVersion: z.literal(1),
  runtimeVersion: z.string().trim().min(1),
  packageVersion: z.string().trim().min(1),
  channel: z.string().trim().min(1),
  platforms: z.record(z.union([
    z.string().trim().min(1),
    runtimeBinaryManifestEntrySchema,
  ])),
});

const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/i;
const MAX_CANONICAL_MANIFEST_BYTES = 1024 * 1024;
const CANONICAL_MANIFEST_TIMEOUT_MS = 30_000;
const canonicalManifestCache = new Map<string, Promise<RuntimeBinaryManifest>>();

export type RuntimeBinaryDownloadEntry = RuntimeBinaryManifestEntry & {
  url: string;
  sha256: string;
};

export type ResolveRuntimeBinaryDownloadEntryOptions = {
  manifest: RuntimeBinaryManifest | null;
  platformKey: string;
  requiredRuntimeVersion?: string | null;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
};

export type ResolvedRuntimeBinaryDownloadEntry = {
  entry: RuntimeBinaryDownloadEntry;
  manifest: RuntimeBinaryManifest;
  manifestUrl: string | null;
  source: 'packaged-manifest' | 'canonical-manifest';
};

export type ResolveRuntimeBinaryOptions = {
  runtimeBinary?: string | null;
  command?: string;
  platform?: NodeJS.Platform;
  arch?: NodeJS.Architecture;
  packageRoot?: string;
  resourceRoot?: string | null;
  env?: NodeJS.ProcessEnv;
};

export type ResolvedRuntimeBinary = {
  source: RuntimeBinarySource;
  path: string;
  exists: boolean;
  platformKey: string;
  manifest: RuntimeBinaryManifest | null;
  manifestEntry: RuntimeBinaryManifestEntry | null;
};

function existingPath(path: string): boolean {
  try {
    return existsSync(path);
  } catch {
    return false;
  }
}

function nonEmpty(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

function normalizeManifestEntry(
  entry: string | RuntimeBinaryManifestEntry | null | undefined,
): RuntimeBinaryManifestEntry | null {
  const result = z.union([z.string().trim().min(1), runtimeBinaryManifestEntrySchema]).safeParse(entry);
  if (!result.success) return null;
  return typeof result.data === 'string' ? { path: result.data } : result.data;
}

function objectValue(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

export function runtimeBinaryInstallCapabilities(
  manifest: RuntimeBinaryManifest | null,
  entry: RuntimeBinaryManifestEntry | null,
): RuntimeBinaryInstallCapabilities {
  let offline = false;
  const bundledDependencyGroups = new Set<string>();
  for (const candidate of [entry?.installModel, manifest?.installModel]) {
    const model = objectValue(candidate);
    if (!model) continue;
    const project = objectValue(model.project);
    offline ||= model.offline === true || project?.offline === true;
    for (const groups of [model.bundledDependencyGroups, project?.bundledDependencyGroups]) {
      if (!Array.isArray(groups)) continue;
      for (const group of groups) {
        if (typeof group === 'string' && group.trim()) bundledDependencyGroups.add(group.trim());
      }
    }
  }
  return { offline, bundledDependencyGroups: [...bundledDependencyGroups] };
}

function publicHttpUrl(value: string, label: string): string {
  const trimmed = value.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`${label} is not a valid URL: ${trimmed}`);
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw new Error(`${label} must be an anonymous HTTP(S) URL: ${trimmed}`);
  }
  return trimmed;
}

function validateDownloadEntry(
  entry: RuntimeBinaryManifestEntry,
  platformKey: string,
  label: string,
  requireSize: boolean,
): RuntimeBinaryDownloadEntry {
  const entryPath = entry.path.trim();
  const segments = entryPath.split('/');
  if (
    isAbsolute(entryPath)
    || /^[a-zA-Z]:[\\/]/.test(entryPath)
    || entryPath.includes('\\')
    || segments[0] !== platformKey
    || segments.some((segment) => !segment || segment === '.' || segment === '..')
  ) {
    throw new Error(`${label} has an unsafe path for ${platformKey}: ${entry.path}`);
  }

  const url = typeof entry.url === 'string' ? publicHttpUrl(entry.url, `${label} URL`) : '';
  const sha256 = entry.sha256?.trim() ?? '';
  if (!url || !SHA256_HEX_PATTERN.test(sha256)) {
    throw new Error(`${label} is missing a valid URL or sha256`);
  }
  if (
    (entry.size !== undefined && (!Number.isSafeInteger(entry.size) || entry.size <= 0))
    || (requireSize && entry.size === undefined)
  ) {
    throw new Error(`${label} is missing a valid positive size`);
  }

  return {
    ...entry,
    path: entryPath,
    url,
    sha256: sha256.toLowerCase(),
  };
}

function assertManifestVersion(
  manifest: RuntimeBinaryManifest,
  requiredRuntimeVersion: string | null | undefined,
  label: string,
): void {
  if (
    requiredRuntimeVersion
    && manifest.runtimeVersion
    && manifest.runtimeVersion !== requiredRuntimeVersion
  ) {
    throw new Error(
      `${label} is for runtime ${manifest.runtimeVersion}, but ${requiredRuntimeVersion} is required`,
    );
  }
}

function assertCanonicalManifestMatches(
  packaged: RuntimeBinaryManifest,
  canonical: RuntimeBinaryManifest,
): void {
  const identityFields = [
    'runtimeVersion',
    'packageVersion',
    'runtimePackageVersion',
    'channel',
  ] as const;
  for (const field of identityFields) {
    if (packaged[field] && packaged[field] !== canonical[field]) {
      throw new Error(
        `Canonical runtime manifest ${field}=${canonical[field] ?? '<missing>'} `
        + `does not match packaged manifest ${field}=${packaged[field]}`,
      );
    }
  }
}

async function fetchCanonicalRuntimeManifest(
  manifestUrl: string,
  options: Pick<ResolveRuntimeBinaryDownloadEntryOptions, 'fetchImpl' | 'signal'>,
): Promise<RuntimeBinaryManifest> {
  const fetchImpl = options.fetchImpl ?? httpFetch;
  const response = await fetchImpl(manifestUrl, {
    headers: RUNTIME_ARTIFACT_HEADERS,
    redirect: 'follow',
    signal: options.signal ?? AbortSignal.timeout(CANONICAL_MANIFEST_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(
      `Canonical runtime manifest download failed: HTTP ${response.status} ${response.statusText} (${manifestUrl})`,
    );
  }

  const contentLength = Number.parseInt(response.headers.get('content-length') ?? '', 10);
  if (Number.isFinite(contentLength) && contentLength > MAX_CANONICAL_MANIFEST_BYTES) {
    throw new Error(`Canonical runtime manifest exceeds ${MAX_CANONICAL_MANIFEST_BYTES} bytes (${manifestUrl})`);
  }
  const body = await response.text();
  if (Buffer.byteLength(body) > MAX_CANONICAL_MANIFEST_BYTES) {
    throw new Error(`Canonical runtime manifest exceeds ${MAX_CANONICAL_MANIFEST_BYTES} bytes (${manifestUrl})`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new Error(`Canonical runtime manifest is not valid JSON (${manifestUrl})`);
  }
  const result = canonicalRuntimeBinaryManifestSchema.safeParse(parsed);
  if (!result.success) {
    throw new Error(`Canonical runtime manifest has an unsupported schema (${manifestUrl})`);
  }
  return result.data;
}

async function loadCanonicalRuntimeManifest(
  manifestUrl: string,
  options: Pick<ResolveRuntimeBinaryDownloadEntryOptions, 'fetchImpl' | 'signal'>,
): Promise<RuntimeBinaryManifest> {
  if (options.fetchImpl || options.signal) {
    return fetchCanonicalRuntimeManifest(manifestUrl, options);
  }

  let pending = canonicalManifestCache.get(manifestUrl);
  if (!pending) {
    pending = fetchCanonicalRuntimeManifest(manifestUrl, options);
    canonicalManifestCache.set(manifestUrl, pending);
  }
  try {
    return await pending;
  } catch (error) {
    if (canonicalManifestCache.get(manifestUrl) === pending) {
      canonicalManifestCache.delete(manifestUrl);
    }
    throw error;
  }
}

/**
 * Resolve a downloadable platform entry. Packaged desktop manifests may only
 * contain the host launcher, so missing targets are loaded from the canonical
 * manifest identified by `artifactManifest`.
 */
export async function resolveRuntimeBinaryDownloadEntry(
  options: ResolveRuntimeBinaryDownloadEntryOptions,
): Promise<ResolvedRuntimeBinaryDownloadEntry | null> {
  const { manifest, platformKey } = options;
  if (!manifest) return null;
  if (manifest.schemaVersion !== undefined && manifest.schemaVersion !== 1) {
    throw new Error(`Packaged runtime manifest has unsupported schema ${manifest.schemaVersion}`);
  }
  assertManifestVersion(manifest, options.requiredRuntimeVersion, 'Packaged runtime manifest');

  const packagedEntry = normalizeManifestEntry(manifest.platforms?.[platformKey]);
  if (packagedEntry?.url && packagedEntry.sha256) {
    return {
      entry: validateDownloadEntry(packagedEntry, platformKey, `Runtime manifest entry ${platformKey}`, false),
      manifest,
      manifestUrl: null,
      source: 'packaged-manifest',
    };
  }

  if (!manifest.artifactManifest) return null;
  const manifestUrl = publicHttpUrl(manifest.artifactManifest, 'Canonical runtime manifest URL');
  const canonical = await loadCanonicalRuntimeManifest(manifestUrl, options);
  assertCanonicalManifestMatches(manifest, canonical);
  assertManifestVersion(canonical, options.requiredRuntimeVersion, 'Canonical runtime manifest');

  const canonicalEntry = normalizeManifestEntry(canonical.platforms?.[platformKey]);
  if (!canonicalEntry) {
    throw new Error(`Canonical runtime manifest has no entry for ${platformKey}`);
  }
  return {
    entry: validateDownloadEntry(
      canonicalEntry,
      platformKey,
      `Canonical runtime manifest entry ${platformKey}`,
      true,
    ),
    manifest: canonical,
    manifestUrl,
    source: 'canonical-manifest',
  };
}

function resolveManifestEntryPath(packageRoot: string, entry: RuntimeBinaryManifestEntry): string {
  return isAbsolute(entry.path)
    ? entry.path
    : resolve(packageRoot, RUNTIME_BINARY_DIR_NAME, entry.path);
}

export function runtimePlatformKey(
  platform: NodeJS.Platform = process.platform,
  arch: NodeJS.Architecture = process.arch,
): string {
  return `${platform}-${arch}`;
}

export function runtimeExecutableName(
  command = variant.runtimeCommand,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === 'win32' && !/\.(exe|cmd|bat)$/i.test(command)) {
    return `${command}.exe`;
  }
  return command;
}

export function runtimeBinaryPackageRoot(): string {
  return packageRootFromModuleUrl(import.meta.url);
}

export function runtimeBinaryResourceRoot(): string | null {
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  return nonEmpty(resourcesPath);
}

export function runtimeBinaryManifestPath(packageRoot = runtimeBinaryPackageRoot()): string {
  return join(packageRoot, RUNTIME_BINARY_DIR_NAME, RUNTIME_BINARY_MANIFEST_NAME);
}

export function readRuntimeBinaryManifest(
  packageRoot = runtimeBinaryPackageRoot(),
): RuntimeBinaryManifest | null {
  const manifestPath = runtimeBinaryManifestPath(packageRoot);
  if (!existingPath(manifestPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(manifestPath, 'utf-8')) as unknown;
    const result = runtimeBinaryManifestSchema.safeParse(parsed);
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

export function packagedRuntimeBinaryPath(
  options: Omit<ResolveRuntimeBinaryOptions, 'runtimeBinary' | 'env'> = {},
): string {
  const packageRoot = options.packageRoot ?? runtimeBinaryPackageRoot();
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const platformKey = runtimePlatformKey(platform, arch);
  const manifest = readRuntimeBinaryManifest(packageRoot);
  const manifestEntry = normalizeManifestEntry(manifest?.platforms?.[platformKey]);
  if (manifestEntry) {
    return resolveManifestEntryPath(packageRoot, manifestEntry);
  }
  return join(
    packageRoot,
    RUNTIME_BINARY_DIR_NAME,
    platformKey,
    runtimeExecutableName(options.command ?? variant.runtimeCommand, platform),
  );
}

export function resolveRuntimeBinary(
  options: ResolveRuntimeBinaryOptions = {},
): ResolvedRuntimeBinary {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const platformKey = runtimePlatformKey(platform, arch);
  const explicit = nonEmpty(options.runtimeBinary);
  if (explicit) {
    return {
      source: 'explicit',
      path: explicit,
      exists: existingPath(explicit),
      platformKey,
      manifest: null,
      manifestEntry: null,
    };
  }

  const envBinary = nonEmpty((options.env ?? process.env)[RUNTIME_BINARY_ENV_VAR]);
  if (envBinary) {
    return {
      source: 'env',
      path: envBinary,
      exists: existingPath(envBinary),
      platformKey,
      manifest: null,
      manifestEntry: null,
    };
  }

  const packageRoot = options.packageRoot ?? runtimeBinaryPackageRoot();
  const resourceRoot = options.resourceRoot === undefined ? runtimeBinaryResourceRoot() : nonEmpty(options.resourceRoot);
  const roots = Array.from(new Set([resourceRoot, packageRoot].filter((root): root is string => Boolean(root))));
  let manifestFallback: ResolvedRuntimeBinary | null = null;
  let pathFallback: ResolvedRuntimeBinary | null = null;

  for (const root of roots) {
    const manifest = readRuntimeBinaryManifest(root);
    const manifestEntry = normalizeManifestEntry(manifest?.platforms?.[platformKey]);
    const path = manifestEntry
      ? resolveManifestEntryPath(root, manifestEntry)
      : packagedRuntimeBinaryPath({ ...options, packageRoot: root, platform, arch });
    const resolved: ResolvedRuntimeBinary = {
      source: 'package',
      path,
      exists: existingPath(path),
      platformKey,
      manifest,
      manifestEntry,
    };
    if (resolved.exists) return resolved;
    if ((manifest || manifestEntry) && !manifestFallback) manifestFallback = resolved;
    pathFallback = resolved;
  }

  return manifestFallback ?? pathFallback ?? {
    source: 'package',
    path: packagedRuntimeBinaryPath({ ...options, packageRoot, platform, arch }),
    exists: false,
    platformKey,
    manifest: null,
    manifestEntry: null,
  };
}

export function resolvePackagedRuntimeBinary(
  options: Omit<ResolveRuntimeBinaryOptions, 'runtimeBinary' | 'env'> = {},
): string | null {
  const resolved = resolveRuntimeBinary({ ...options, env: {} });
  return resolved.source === 'package' && resolved.exists ? resolved.path : null;
}
