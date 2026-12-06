import { homedir } from 'node:os';
import { join } from 'node:path';
import { runtimeDataRoot, runtimeInstallRoot, runtimeLogRoot, pshHomeRoot } from '../runtime-bootstrap.js';
import { variant as currentVariant, type VariantManifest } from '../variant.js';

export type RuntimeToolchainPaths = {
  readonly pshHome: string;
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
  pshHome?: string;
  runtimeHome?: string;
  dataDir?: string;
  logDir?: string;
};

export function defaultRuntimeHomeForVariant(variantName: string = currentVariant.variant): string {
  const dataDir = variantName === 'prod'
    ? 'psh'
    : variantName === 'beta'
      ? 'psh-beta'
      : variantName === 'dev'
        ? 'psh-dev'
        : currentVariant.dataDir;
  return join(process.env.PSH_HOME ?? join(homedir(), `.${dataDir}`), 'runtime');
}

export function runtimeToolchainPaths(options: RuntimeToolchainPathOptions = {}): RuntimeToolchainPaths {
  const variant = options.variant ?? currentVariant;
  const pshHome = options.pshHome ?? pshHomeRoot({ variant });
  const runtimeHome = options.runtimeHome ?? runtimeInstallRoot({ variant });
  const dataDir = options.dataDir ?? runtimeDataRoot({ variant });
  const logDir = options.logDir ?? runtimeLogRoot({ variant });
  const toolchainDir = join(runtimeHome, 'toolchain');
  return {
    pshHome,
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
