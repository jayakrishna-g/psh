import { isBetaReleaseSignal } from '../../utils/release-channel.js';

export const STABLE_VSCODE_EXTENSION_PACKAGE = 'cairnly-vscode-extension';
export const BETA_VSCODE_EXTENSION_PACKAGE = 'cairnly-vscode-extension-beta';

export function vscodeExtensionPackageNameForVariant(
  variantName: string | null | undefined,
  manifestPackageName?: string | null,
  releaseVersion?: string | null,
  releaseChannel?: string | null,
): string {
  if (isBetaReleaseSignal(variantName, releaseVersion, releaseChannel)) {
    return BETA_VSCODE_EXTENSION_PACKAGE;
  }
  const packageName = typeof manifestPackageName === 'string' ? manifestPackageName.trim() : '';
  if (packageName && packageName !== BETA_VSCODE_EXTENSION_PACKAGE) return packageName;
  return STABLE_VSCODE_EXTENSION_PACKAGE;
}

export function vscodeExtensionIdForPackageName(packageName: string): string {
  return `cairnly.${packageName}`;
}

export function vscodeExtensionLabelForPackageName(packageName: string): string {
  return packageName === BETA_VSCODE_EXTENSION_PACKAGE ? 'VS Code Extension Beta' : 'VS Code Extension';
}

export function vscodeExtensionVsixFilename(packageName: string, version: string): string {
  return `${packageName}-${version}.vsix`;
}

export function vscodeExtensionVersionFromListOutput(
  output: string,
  extensionId: string,
): string | null {
  const target = extensionId.trim().toLowerCase();
  if (!target) return null;

  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    const versionSeparator = line.lastIndexOf('@');
    const listedId = versionSeparator >= 0 ? line.slice(0, versionSeparator) : line;
    if (listedId.trim().toLowerCase() !== target) continue;

    if (versionSeparator < 0) return null;
    return line.slice(versionSeparator + 1).trim() || null;
  }

  return null;
}

export function vscodeExtensionListIncludes(output: string, extensionId: string): boolean {
  const target = extensionId.trim().toLowerCase();
  if (!target) return false;

  return output.split(/\r?\n/).some((rawLine) => {
    const line = rawLine.trim();
    if (!line) return false;
    const versionSeparator = line.lastIndexOf('@');
    const listedId = versionSeparator >= 0 ? line.slice(0, versionSeparator) : line;
    return listedId.trim().toLowerCase() === target;
  });
}

export function normalizeGitLabPackageHost(value: string | null | undefined): string | null {
  if (!value) return null;
  return value.trim().replace(/^https?:\/\//, '').replace(/\/+$/, '') || null;
}

export function vscodeExtensionGitLabPackageUrl({
  host,
  projectId,
  packageName,
  version,
  filename,
}: {
  host: string;
  projectId: string;
  packageName: string;
  version: string;
  filename: string;
}): string {
  return `https://${host}/api/v4/projects/${encodeURIComponent(projectId)}/packages/generic/${encodeURIComponent(packageName)}/${encodeURIComponent(version)}/${encodeURIComponent(filename)}`;
}
