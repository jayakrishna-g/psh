import { homedir } from 'node:os';
import { join } from 'node:path';
import { runtimeDataRoot, runtimeInstallRoot, runtimeLogRoot, cairnlyHomeRoot } from '../runtime-bootstrap.js';
import { variant as currentVariant, type VariantManifest } from '../variant.js';

export type RuntimeToolchainPaths = {
  readonly cairnlyHome: string;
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
  cairnlyHome?: string;
  runtimeHome?: string;
  dataDir?: string;
  logDir?: string;
};

export function defaultRuntimeHomeForVariant(variantName: string = currentVariant.variant): string {
  const dataDir = variantName === 'prod'
    ? 'cairnly'
    : variantName === 'beta'
      ? 'cairnly-beta'
      : variantName === 'dev'
        ? 'cairnly-dev'
        : currentVariant.dataDir;
  return join(process.env.CAIRNLY_HOME ?? join(homedir(), `.${dataDir}`), 'runtime');
}

export function runtimeToolchainPaths(options: RuntimeToolchainPathOptions = {}): RuntimeToolchainPaths {
  const variant = options.variant ?? currentVariant;
  const cairnlyHome = options.cairnlyHome ?? cairnlyHomeRoot({ variant });
  const runtimeHome = options.runtimeHome ?? runtimeInstallRoot({ variant });
  const dataDir = options.dataDir ?? runtimeDataRoot({ variant });
  const logDir = options.logDir ?? runtimeLogRoot({ variant });
  const toolchainDir = join(runtimeHome, 'toolchain');
  return {
    cairnlyHome,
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
