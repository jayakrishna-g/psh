import { app } from 'electron';
import { variant } from 'cairnly-runtime-bindings/node';
import type { ExtensionProvider, ExtensionContext, ExtensionDetectResult, ExtensionInstallResult } from './types.js';
import {
  buildCliInstallCommand,
  cliIdentityForDesktopVersion,
  cliInstallAvailability,
  commandInstallStatus,
  commandVersion,
  findCommand,
  npmRegistry,
  runInstall,
} from '../../utils/commands.js';

async function detect(): Promise<ExtensionDetectResult> {
  // Release flow writes the same resolved version into desktop/package.json
  // and cli/package.json. The bundled variant owns channel-specific CLI
  // identity, so a gateway manifest cannot cross-wire beta to stable names.
  const requiredVersion = app.getVersion();
  const { commandName, packageName } = cliIdentityForDesktopVersion(requiredVersion, variant);
  // Per-variant package name: stable installs `cairnly-cli` (bin `cairnly`),
  // beta installs `cairnly-cli-beta` (bin `cairnly-beta`). The variant manifest
  // is bundled into the desktop app at build time, so this matches
  // whatever channel the user installed.
  const [commandPath, nodePath, npmPath] = await Promise.all([
    findCommand(commandName),
    findCommand('node'),
    findCommand('npm'),
  ]);
  const version = commandPath ? await commandVersion(commandPath) : null;
  const status = commandInstallStatus(commandPath, version, requiredVersion);
  const availability = cliInstallAvailability(nodePath, npmPath);
  const installCommand = buildCliInstallCommand({
    packageName,
    version: requiredVersion,
    registry: npmRegistry(),
  });

  return {
    id: 'cairnly-cli',
    label: 'Cairnly CLI',
    status,
    version,
    detail: cliDetail({ commandName, commandPath, status, version, requiredVersion }),
    installCommand,
    canInstall: availability.canInstall,
    installBlockedReason: availability.installBlockedReason,
    meta: { commandName, commandPath, packageName, requiredVersion, nodePath, npmPath },
  };
}

function cliDetail({
  commandName,
  commandPath,
  status,
  version,
  requiredVersion,
}: {
  commandName: string;
  commandPath: string | null;
  status: ReturnType<typeof commandInstallStatus>;
  version: string | null;
  requiredVersion: string;
}): string {
  if (!commandPath) return `${commandName} was not found on PATH.`;
  if (status === 'installed') return `${commandName} is available.`;
  if (!version) return `${commandName} is installed but could not report a version.`;
  return `${commandName} ${version} does not match required ${requiredVersion}.`;
}

async function install(): Promise<ExtensionInstallResult> {
  const version = app.getVersion();
  const { packageName } = cliIdentityForDesktopVersion(version, variant);
  const [nodePath, npmPath] = await Promise.all([findCommand('node'), findCommand('npm')]);
  const availability = cliInstallAvailability(nodePath, npmPath);
  if (!availability.canInstall || !npmPath) {
    return { ok: false, message: availability.installBlockedReason ?? 'CLI install is unavailable.' };
  }
  return runInstall(npmPath, ['install', '-g', `${packageName}@${version}`, '--registry', npmRegistry()]);
}

export const cairnlyCliExtension: ExtensionProvider = {
  id: 'cairnly-cli',
  label: 'Cairnly CLI',
  experimental: false,
  detect,
  install,
};
