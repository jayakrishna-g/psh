import { basename, join } from 'node:path';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

import {
  createAttachedRuntimeCliAdapter,
  createLocalRuntimeCliAdapter,
  ensurePackagedRuntimeBinaryResourceRoot,
  runtimeBootstrapOptions,
  type RuntimeBootstrapEvent,
  type RuntimeCliAdapter,
  variant,
} from 'cairnly-runtime-bindings/node';
import { configureRuntimeAuthToken } from 'cairnly-runtime-bindings/node';

/** Adopt the daemon's transport bearer token after ensure/discovery so HTTP
 * calls (whoami, update checks, chat APIs) pass the runtime's bearer gate. */
export async function ensureRuntimeReadyWithAuth(adapter: RuntimeCliAdapter): Promise<string> {
  const runtimeUrl = await adapter.ensureReady();
  configureRuntimeAuthToken(adapter.authToken(), runtimeUrl);
  return runtimeUrl;
}

const MODULE_DIR = fileURLToPath(new URL('.', import.meta.url));
const require = createRequire(import.meta.url);

function isDevelopmentSourceRun(): boolean {
  return basename(MODULE_DIR.replace(/[\\/]+$/, '')) === 'src';
}

function repoRuntimeDir(): string {
  return join(MODULE_DIR, '..', '..', 'runtime');
}

/**
 * Resource root of the desktop app this CLI was bundled into, when the CLI
 * entry sits inside the app's Resources directory (Resources/cli/index.js).
 * Unlike the desktop main process, the CLI runs under a plain toolchain Node,
 * so process.resourcesPath is absent — derive the location from the entry
 * itself: a sibling runtime-bin/manifest.json marks the app Resources root.
 * Returns null in npm installs, dev-source runs, or staged layouts without a
 * bundled runtime.
 */
export function bundledCliRuntimeResourceRoot(): string | null {
  if (process.env.CAIRNLY_BUNDLED_CLI !== '1') return null;

  // Test hook: staged Resources/cli layout for the package's unit tests,
  // which run from src/ and would otherwise short-circuit as a dev-source run.
  const stagedEntryDir = process.env.CAIRNLY_TEST_CLI_ENTRY_DIR?.trim() || null;
  if (stagedEntryDir) {
    const resourcesRoot = join(stagedEntryDir, '..');
    return existsSync(join(resourcesRoot, 'runtime-bin', 'manifest.json'))
      ? resourcesRoot
      : null;
  }

  if (isDevelopmentSourceRun()) return null;

  const candidates = [join(MODULE_DIR, '..'), join(MODULE_DIR, '..', '..')];
  for (const resourcesRoot of candidates) {
    if (existsSync(join(resourcesRoot, 'runtime-bin', 'manifest.json'))) {
      return resourcesRoot;
    }
  }
  return null;
}

function cliVersion(): string {
  // Bundled mode: package.json is absent next to the packaged entry;
  // CAIRNLY_APP_VERSION is baked by build.mjs --standalone.
  if (process.env.CAIRNLY_BUNDLED_CLI === '1' && process.env.CAIRNLY_APP_VERSION) {
    return String(process.env.CAIRNLY_APP_VERSION);
  }
  try {
    return String(require('../package.json').version || process.env.CAIRNLY_CLIENT_VERSION || '0.1.0');
  } catch {
    return process.env.CAIRNLY_CLIENT_VERSION || '0.1.0';
  }
}

/** Test seams for the adapter wiring; production calls use the real modules. */
export type RuntimeCliAdapterDeps = {
  isDevelopmentSourceRun?: () => boolean;
  bundledResourceRoot?: () => string | null;
  ensurePackagedRuntimeBinaryResourceRoot?: typeof ensurePackagedRuntimeBinaryResourceRoot;
  runtimeBootstrapOptions?: typeof runtimeBootstrapOptions;
  createLocalRuntimeCliAdapter?: typeof createLocalRuntimeCliAdapter;
  /**
   * Slow-startup progress. The very first launch downloads the runtime
   * launcher and unpacks its Python dependencies, which takes minutes; with no
   * listener the terminal stays blank and `cairnly` looks hung.
   */
  onProgress?: (event: RuntimeBootstrapEvent) => void;
};

export async function createRuntimeCliAdapter(
  scopeUserId?: string,
  deps: RuntimeCliAdapterDeps = {},
): Promise<RuntimeCliAdapter> {
  const attachedRuntimeUrl = process.env.CAIRNLY_RUNTIME_URL?.trim();
  if (attachedRuntimeUrl) {
    return createAttachedRuntimeCliAdapter(attachedRuntimeUrl);
  }

  const isDev = deps.isDevelopmentSourceRun?.() ?? isDevelopmentSourceRun();
  const bootstrapOptions = deps.runtimeBootstrapOptions ?? runtimeBootstrapOptions;
  const createLocal = deps.createLocalRuntimeCliAdapter ?? createLocalRuntimeCliAdapter;
  const baseOptions = {
    clientName: 'cli' as const,
    clientVersion: cliVersion(),
    requiredRuntimeVersion: process.env.CAIRNLY_REQUIRED_RUNTIME_VERSION || cliVersion(),
    variant,
    channel: variant.electronUpdateChannel,
    scopeUserId,
    onProgress: deps.onProgress,
  };

  if (!isDev) {
    // Bundled into the desktop app: the runtime binary ships next to the CLI
    // entry (Resources/runtime-bin), and the packaged runtime is mandatory —
    // never fall back to a uv index install for a version that CI does not
    // publish as a wheel.
    const bundledResourceRoot = deps.bundledResourceRoot?.() ?? bundledCliRuntimeResourceRoot();
    if (bundledResourceRoot) {
      return createLocal(bootstrapOptions({
        ...baseOptions,
        runtimeBinaryResourceRoot: bundledResourceRoot,
        packagedRuntimeRequired: true,
      }));
    }
    // npm install: the package ships runtime-bin/manifest.json only — the
    // platform launcher bytes are not in the tarball. Download the launcher
    // from the manifest's public URL into the shared runtime cache (sha256 +
    // size verified) and treat that cache as the packaged resource root, so
    // startup never needs the uv/PyPI wheel path — a CLI-only release
    // (cli-npm-release) never publishes cairnly-local-runtime wheels. A manifest
    // without a download entry (older packages) keeps the legacy uv fallback.
    const ensurePackaged = deps.ensurePackagedRuntimeBinaryResourceRoot
      ?? ensurePackagedRuntimeBinaryResourceRoot;
    const cacheRoot = await ensurePackaged({ ...baseOptions, packagedRuntimeRequired: true });
    const packaged = cacheRoot
      ? { runtimeBinaryResourceRoot: cacheRoot, packagedRuntimeRequired: true as const }
      : {};
    return createLocal(bootstrapOptions({ ...baseOptions, ...packaged }));
  }
  return createLocal({
    devSourceRun: true,
    repoRuntimeDir: repoRuntimeDir(),
    scopeUserId,
    // Dev-source builds the adapter options directly (no ensure-runtime
    // transform), so the listener attaches under its adapter-level name.
    onBootstrapEvent: deps.onProgress,
  });
}
