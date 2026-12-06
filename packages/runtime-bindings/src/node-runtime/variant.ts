/**
 * Variant manifest — single reader for all Node clients.
 *
 * Resolution order:
 * 1. CAIRNLY_VARIANT_FILE env var (explicit override — release-cli sets this
 *    during builds; dev hot-reload + tests point it at
 *    variant.{beta,prod,dev}.json to select a non-prod variant).
 * 2. Bundled variant.json next to the package (packaged production
 *    builds). This is the source of truth in a shipped artifact; an
 *    ambient CAIRNLY_VARIANT env on the end-user's machine must not override
 *    the channel baked into the build.
 * 3. CAIRNLY_VARIANT env var (fallback when no bundled file is present —
 *    typical for unpackaged dev shells before any `release-cli generate`
 *    run).
 * 4. Default prod values.
 *
 * Tests should prefer CAIRNLY_VARIANT_FILE over CAIRNLY_VARIANT so a stale
 * generated variant.json in the source tree does not shadow the
 * requested variant.
 *
 * The Electron update channel can be overridden with ELECTRON_UPDATE_CHANNEL,
 * RELEASE_CHANNEL, or CHANNEL so release/package commands can select a feed
 * without editing variant JSON.
 *
 * All Node clients import { variant } from here — nobody reads the JSON directly.
 */

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

export type ElectronUpdateChannel = 'latest' | 'beta' | 'nightly';

export type VariantName = 'prod' | 'beta' | 'nightly' | 'dev';

export type VariantManifest = {
  readonly variant: VariantName;
  readonly appName: string;
  readonly appId: string;
  readonly dataDir: string;
  readonly runtimeCommand: string;
  readonly cliCommand: string;
  /**
   * npm package name to install when the desktop's CLI extension provider
   * runs `npm install -g <name>`. Stable ships `cairnly-cli` whose `bin` is
   * `cairnly`; beta ships `cairnly-cli-beta` whose `bin` is `cairnly-beta`, letting a
   * user keep both binaries on PATH without collision.
   */
  readonly cliPackageName: string;
  readonly electronUpdateChannel: ElectronUpdateChannel;
};

const DEFAULT_VARIANT: VariantManifest = {
  variant: 'prod',
  appName: 'Cairnly',
  appId: 'com.cairnly',
  dataDir: 'cairnly',
  runtimeCommand: 'cairnly-local-runtime',
  cliCommand: 'cairnly',
  cliPackageName: 'cairnly-cli',
  electronUpdateChannel: 'latest',
};

const BUILTIN_VARIANTS: Record<string, VariantManifest> = {
  prod: DEFAULT_VARIANT,
  beta: {
    variant: 'beta',
    appName: 'CairnlyBeta',
    appId: 'com.cairnly.beta',
    dataDir: 'cairnly-beta',
    runtimeCommand: 'cairnly-local-runtime-beta',
    cliCommand: 'cairnly-beta',
    cliPackageName: 'cairnly-cli-beta',
    electronUpdateChannel: 'beta',
  },
  nightly: {
    variant: 'nightly',
    appName: 'Cairnly Nightly',
    appId: 'com.cairnly.nightly',
    dataDir: 'cairnly-nightly',
    runtimeCommand: 'cairnly-local-runtime-nightly',
    cliCommand: 'cairnly-nightly',
    cliPackageName: 'cairnly-cli-nightly',
    electronUpdateChannel: 'nightly',
  },
  dev: {
    variant: 'dev',
    appName: 'Cairnly Dev',
    appId: 'com.cairnly.dev',
    dataDir: 'cairnly-dev',
    runtimeCommand: 'cairnly-local-runtime-dev',
    cliCommand: 'cairnly-dev',
    cliPackageName: 'cairnly-cli-dev',
    electronUpdateChannel: 'latest',
  },
};

const variantManifestPatchSchema = z.object({
  variant: z.enum(['prod', 'beta', 'nightly', 'dev']).optional(),
  appName: z.string().trim().min(1).optional(),
  appId: z.string().trim().min(1).optional(),
  dataDir: z.string().trim().min(1).optional(),
  runtimeCommand: z.string().trim().min(1).optional(),
  cliCommand: z.string().trim().min(1).optional(),
  cliPackageName: z.string().trim().min(1).optional(),
  electronUpdateChannel: z.string().trim().min(1).optional(),
}).passthrough();

function readVariantManifestPatch(path: string): Partial<VariantManifest> | null {
  const parsed = variantManifestPatchSchema.safeParse(JSON.parse(readFileSync(path, 'utf-8')));
  return parsed.success ? parsed.data as Partial<VariantManifest> : null;
}

function normalizeElectronUpdateChannel(value: unknown): ElectronUpdateChannel {
  const raw = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!raw || raw === 'stable' || raw === 'latest') return 'latest';
  // Nightly has its own updater feed — same mapping as the
  // desktop updater. Without this, an env channel of 'nightly' would
  // normalize to 'latest' and point a nightly build at the stable feed.
  if (raw === 'beta' || raw === 'nightly') return raw;
  return 'latest';
}

function normalizeVariant(manifest: VariantManifest): VariantManifest {
  const channelOverride =
    process.env.ELECTRON_UPDATE_CHANNEL ||
    process.env.RELEASE_CHANNEL ||
    process.env.CHANNEL;
  return {
    ...manifest,
    electronUpdateChannel: normalizeElectronUpdateChannel(
      channelOverride || manifest.electronUpdateChannel,
    ),
  };
}

function loadVariant(): VariantManifest {
  // 1. Explicit file override (release-cli sets this during builds; tests
  //    and dev hot-reload point it at variant.{prod,beta,dev}.json).
  const envPath = process.env.CAIRNLY_VARIANT_FILE;
  if (envPath) {
    try {
      const patch = readVariantManifestPatch(envPath);
      if (patch) return normalizeVariant({ ...DEFAULT_VARIANT, ...patch });
    } catch {
      // Fall through
    }
  }

  // 2. Bundled variant.json next to this module — the source of truth in a
  //    packaged build. An ambient CAIRNLY_VARIANT env on the end-user's machine
  //    must not override the channel baked into the build, so we check the
  //    bundled file BEFORE the env-name fallback.
  //
  //    In ESM package installs, import.meta.url points at runtime-bindings/dist.
  //    In bundled CommonJS clients (VS Code extension), __dirname points at
  //    the generated dist directory.
  const moduleDirs: string[] = [];
  const metaUrl = typeof import.meta.url === 'string' ? import.meta.url : undefined;
  if (metaUrl) {
    moduleDirs.push(dirname(fileURLToPath(metaUrl)));
  }
  if (typeof __dirname === 'string') {
    moduleDirs.push(__dirname);
  }

  for (const moduleDir of Array.from(new Set(moduleDirs))) {
    for (const candidate of [
      join(moduleDir, '..', 'variant.json'),   // dist/../variant.json
      join(moduleDir, '..', '..', 'variant.json'), // deeper nesting
    ]) {
      try {
        const patch = readVariantManifestPatch(candidate);
        if (patch) return normalizeVariant({ ...DEFAULT_VARIANT, ...patch });
      } catch {
        // Not found, try next
      }
    }
  }

  // 3. CAIRNLY_VARIANT env name (fallback for unpackaged dev shells where no
  //    bundled file is present yet). Tests should NOT rely on this path —
  //    use CAIRNLY_VARIANT_FILE instead so a stale generated variant.json in
  //    the source tree does not shadow the requested variant.
  const envVariant = process.env.CAIRNLY_VARIANT;
  if (envVariant && BUILTIN_VARIANTS[envVariant]) {
    return normalizeVariant(BUILTIN_VARIANTS[envVariant]);
  }

  // 4. Default
  return normalizeVariant(DEFAULT_VARIANT);
}

export const variant: VariantManifest = loadVariant();
