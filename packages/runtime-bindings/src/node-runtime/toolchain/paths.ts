import { homedir } from 'node:os';
import { join } from 'node:path';
import { runtimeDataRoot, runtimeInstallRoot, runtimeLogRoot, zodHomeRoot } from '../runtime-bootstrap.js';
import { variant as currentVariant, type VariantManifest } from '../variant.js';

export type RuntimeToolchainPaths = {
  readonly zodHome: string;
  readonly runtimeHome: string;
  readonly dataDir: string;
  readonly logDir: string;
  readonly inventoryPath: string;
  readonly versionsDir: string;
  readonly libDir: string;
  readonly toolsDir: string;
  readonly cacheDir: string;
};

export type RuntimeToolchainPathOptions = {
  variant?: VariantManifest;
  zodHome?: string;
  runtimeHome?: string;
  dataDir?: string;
  logDir?: string;
};

export function defaultRuntimeHomeForVariant(variantName: string = currentVariant.variant): string {
  const dataDir = variantName === 'prod'
    ? 'zod'
    : variantName === 'beta'
      ? 'zod-beta'
      : variantName === 'dev'
        ? 'zod-dev'
        : currentVariant.dataDir;
  return join(process.env.ZOD_HOME ?? join(homedir(), `.${dataDir}`), 'runtime');
}

export function runtimeToolchainPaths(options: RuntimeToolchainPathOptions = {}): RuntimeToolchainPaths {
  const variant = options.variant ?? currentVariant;
  const zodHome = options.zodHome ?? zodHomeRoot({ variant });
  const runtimeHome = options.runtimeHome ?? runtimeInstallRoot({ variant });
  const dataDir = options.dataDir ?? runtimeDataRoot({ variant });
  const logDir = options.logDir ?? runtimeLogRoot({ variant });
  const toolchainDir = join(runtimeHome, 'toolchain');
  return {
    zodHome,
    runtimeHome,
    dataDir,
    logDir,
    inventoryPath: join(toolchainDir, 'inventory.json'),
    versionsDir: join(toolchainDir, 'versions'),
    libDir: join(toolchainDir, 'lib'),
    toolsDir: join(toolchainDir, 'tools'),
    cacheDir: join(runtimeHome, 'cache', 'downloads'),
  };
}
