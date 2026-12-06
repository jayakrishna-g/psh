/**
 * Desktop bridge for runtime-bindings-owned paths.
 *
 * Runtime-bindings owns runtime lifecycle and folder layout.
 * Desktop still needs a tiny wrapper for main-process startup env, menu links,
 * and reset actions.
 */

import { rm } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { homedir } from 'node:os';
import { runtimeDataRoot, runtimeInstallRoot, runtimeLogRoot, variant, pshHomeRoot } from 'psh-runtime-bindings/node';

export type RuntimeHomePaths = {
  readonly pshHome: string;
  readonly home: string;
  readonly dataDir: string;
  readonly logDir: string;
  readonly inventoryPath: string;
  readonly versionsDir: string;
  readonly libDir: string;
  readonly toolsDir: string;
  readonly cacheDir: string;
};

let _resolved: RuntimeHomePaths | null = null;

export function defaultRuntimeHome(variantName: string = variant.variant): string {
  const dataDir = variantName === 'prod'
    ? 'psh'
    : variantName === 'beta'
      ? 'psh-beta'
      : variantName === 'dev'
        ? 'psh-dev'
        : variant.dataDir;
  return join(process.env.PSH_HOME ?? join(homedir(), `.${dataDir}`), 'runtime');
}

export function runtimeHomePaths(): RuntimeHomePaths {
  if (_resolved) return _resolved;
  const pshHome = pshHomeRoot({ variant });
  const home = runtimeInstallRoot({ variant });
  const dataDir = runtimeDataRoot({ variant });
  const logDir = runtimeLogRoot({ variant });
  const toolchainDir = join(home, 'toolchain');
  _resolved = {
    pshHome,
    home,
    dataDir,
    logDir,
    inventoryPath: join(toolchainDir, 'inventory.json'),
    versionsDir: join(toolchainDir, 'versions'),
    libDir: join(toolchainDir, 'lib'),
    toolsDir: join(toolchainDir, 'tools'),
    cacheDir: join(home, 'cache', 'downloads'),
  };
  return _resolved;
}

export function resetRuntimeHomePathsForTests(): void {
  _resolved = null;
}

/**
 * Resolve the runtime-owned data directory without spawning a subprocess.
 * Mirrors `_base_data_dir()` in `runtime/local_runtime/settings.py`: unified
 * `~/.${variant.dataDir}` across platforms, with `PSH_DATA_DIR` as an override.
 */
export function runtimeDataDir(): string {
  return runtimeDataRoot({ variant });
}

/**
 * Give a child access to the parent environment without publishing Runtime
 * storage paths. The managed toolchain `lib/` aggregator is deliberately NOT
 * prepended to PATH: its pinned binaries are for the app's own embedded use
 * (e.g. the bundled dugite git resolves its exec-path relative to itself and
 * breaks every remote operation when run bare from PATH), and publishing it
 * shadowed the user's own tools in every terminal and agent shell. Children
 * inherit PATH untouched; anything that needs a pinned tool must resolve it
 * explicitly via `runtimeToolchainCommandPath`.
 */
export function runtimeToolEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const segments = (baseEnv.PATH ?? '').split(delimiter).filter(Boolean);
  return {
    ...baseEnv,
    PATH: segments.join(delimiter),
  };
}

/** Build a private CLI launch environment; never mutate the Desktop process. */
export function runtimeLaunchEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const { pshHome, home, dataDir, logDir } = runtimeHomePaths();
  return {
    ...runtimeToolEnv(baseEnv),
    PSH_HOME: pshHome,
    PSH_DATA_DIR: dataDir,
    PSH_RUNTIME_HOME: home,
    PSH_LOG_DIR: logDir,
  };
}

/**
 * After-the-fact removal of all stale entries — used by `app.reset` to wipe
 * everything before a fresh install. Caller should also reset the inventory.
 */
export async function wipeRuntimeHome(): Promise<void> {
  const { home } = runtimeHomePaths();
  await rm(home, { recursive: true, force: true });
}

/**
 * Last-resort removal of durable runtime data such as the SQLite DB and auth
 * cache. Per-version daemon locks/logs live under `PSH_RUNTIME_HOME` and are
 * removed by `wipeRuntimeHome()`.
 */
export async function wipeRuntimeData(): Promise<void> {
  const dir = runtimeDataDir();
  await rm(dir, { recursive: true, force: true });
}
