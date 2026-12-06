import { app } from 'electron';
import log from 'electron-log/main.js';
import { mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { variant } from 'cairnly-runtime-bindings/node';
import { detectEditor } from '../../../../editors/launch.js';
import { gitLabAuthHeaders, packagedUpdateConfigPath, readPackagedUpdateConfig } from '../../../../updater/auth.js';
import { captureCommand, commandInstallStatus, runInstall } from '../../utils/commands.js';
import type { ExtensionProvider, ExtensionDetectResult, ExtensionInstallResult } from './types.js';
import {
  normalizeGitLabPackageHost,
  vscodeExtensionGitLabPackageUrl,
  vscodeExtensionIdForPackageName,
  vscodeExtensionLabelForPackageName,
  vscodeExtensionListIncludes,
  vscodeExtensionPackageNameForVariant,
  vscodeExtensionVersionFromListOutput,
  vscodeExtensionVsixFilename,
} from './vscode-extension-identity.js';
import { desktopHttp } from '../../../../net/desktop-fetch.js';

const DEFAULT_PACKAGE_NAME = vscodeExtensionPackageNameForVariant(
  variant.variant,
  null,
  app.getVersion(),
  variant.electronUpdateChannel,
);
const DEFAULT_LABEL = vscodeExtensionLabelForPackageName(DEFAULT_PACKAGE_NAME);

type VscodeDownloadInfo = {
  url: string | null;
  headers: Record<string, string>;
  fallbackHeaders: Record<string, string>;
  host: string | null;
  projectId: string | null;
  packageName: string;
  version: string;
  filename: string;
};

async function safePackagedUpdateConfig() {
  try {
    return await readPackagedUpdateConfig();
  } catch {
    return null;
  }
}

function gitLabFetchHeaders(token: string | null | undefined): Record<string, string> {
  if (!token) return {};
  const headers = gitLabAuthHeaders(token);
  return Object.fromEntries(
    Object.entries(headers).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
  );
}

async function resolveVscodeDownloadInfo(): Promise<VscodeDownloadInfo> {
  const packagedConfig = await safePackagedUpdateConfig();
  const version = app.getVersion();
  const releaseChannel =
    packagedConfig?.channel ||
    process.env.ELECTRON_UPDATE_CHANNEL ||
    process.env.RELEASE_CHANNEL ||
    process.env.CHANNEL ||
    variant.electronUpdateChannel;
  const packageName = vscodeExtensionPackageNameForVariant(
    variant.variant,
    null,
    version,
    releaseChannel,
  );
  const filename = vscodeExtensionVsixFilename(packageName, version);
  const host = normalizeGitLabPackageHost(
    packagedConfig?.host ||
      process.env.GITLAB_HOST ||
      process.env.GITLAB_URL ||
      null,
  );
  const projectId = packagedConfig?.projectId || process.env.GITLAB_PROJECT_ID || null;
  const genericPackageName = process.env.GITLAB_VSCODE_PACKAGE_NAME || packageName;
  const token =
    packagedConfig?.token ||
    process.env.CAIRNLY_RELEASE_FEED_TOKEN ||
    process.env.GITLAB_PRIVATE_TOKEN ||
    process.env.GITLAB_TOKEN ||
    null;

  return {
    url: host && projectId
      ? vscodeExtensionGitLabPackageUrl({
        host,
        projectId,
        packageName: genericPackageName,
        version,
        filename,
      })
      : null,
    headers: gitLabFetchHeaders(token),
    fallbackHeaders: {},
    host,
    projectId,
    packageName,
    version,
    filename,
  };
}

function downloadLogContext(download: VscodeDownloadInfo) {
  return {
    hasUrl: Boolean(download.url),
    url: download.url,
    host: download.host,
    projectId: download.projectId,
    packageName: download.packageName,
    version: download.version,
    filename: download.filename,
    authHeaderNames: Object.keys(download.headers),
    fallbackAuthHeaderNames: Object.keys(download.fallbackHeaders),
    resourcesPath: process.resourcesPath,
    updateConfigPath: packagedUpdateConfigPath(),
  };
}

async function detect(): Promise<ExtensionDetectResult> {
  const download = await resolveVscodeDownloadInfo();
  const { version, packageName } = download;
  const extensionId = vscodeExtensionIdForPackageName(packageName);
  const label = vscodeExtensionLabelForPackageName(packageName);
  const vscodeBinary = await detectEditor('vscode');
  const canRunCodeCli = Boolean(vscodeBinary && !vscodeBinary.startsWith('__open_a:'));
  let installed = false;
  let installedVersion: string | null = null;
  let detail = 'VS Code extension status is unavailable.';

  if (canRunCodeCli && vscodeBinary) {
    // The VS Code CLI is `code.cmd` on Windows — managedCommandSpawn handles the
    // shell:true + arg-quoting + windowsHide that a `.cmd` shim needs.
    const versionList = await captureCommand(
      vscodeBinary,
      ['--list-extensions', '--show-versions'],
      10_000,
    );
    if (versionList.ok) {
      installed = vscodeExtensionListIncludes(versionList.stdout, extensionId);
      installedVersion = vscodeExtensionVersionFromListOutput(versionList.stdout, extensionId);
    } else {
      const list = await captureCommand(vscodeBinary, ['--list-extensions'], 10_000);
      installed = list.ok && vscodeExtensionListIncludes(list.stdout, extensionId);
    }
  } else if (vscodeBinary) {
    detail = 'VS Code is installed, but the code CLI is not available.';
  } else {
    detail = 'VS Code was not found.';
  }

  const status = canRunCodeCli
    ? commandInstallStatus(installed ? extensionId : null, installedVersion, version)
    : 'unavailable';
  if (canRunCodeCli) {
    if (status === 'installed') {
      detail = installedVersion ? `${label} ${installedVersion} is installed.` : `${label} is installed.`;
    } else if (status === 'outdated') {
      detail = installedVersion
        ? `${label} ${installedVersion} does not match required ${version}.`
        : `${label} is installed but could not report a version.`;
    } else {
      detail = `${label} is not installed.`;
    }
  }

  const downloadUrl = download.url;
  const canInstall = canRunCodeCli && Boolean(downloadUrl);

  return {
    id: 'vscode-extension',
    label,
    status,
    version: installedVersion,
    detail,
    installCommand: canRunCodeCli
      ? `code --install-extension ${downloadUrl ?? `<${vscodeExtensionVsixFilename(packageName, version)}>`} --force`
      : null,
    canInstall,
    installBlockedReason: !canRunCodeCli
      ? 'VS Code CLI is not available.'
      : !downloadUrl
        ? 'GitLab package download URL is not configured.'
        : null,
    meta: {
      commandPath: canRunCodeCli ? vscodeBinary : null,
      downloadUrl,
      extensionId,
      gitLabHost: download.host,
      gitLabProjectId: download.projectId,
      packageName,
      requiredVersion: version,
      vsixFilename: download.filename,
    },
  };
}

function shouldRetryWithFallbackAuth(status: number): boolean {
  return status === 401 || status === 403 || status === 404;
}

async function fetchVsix(url: string, download: VscodeDownloadInfo): Promise<Response> {
  log.info('[vscode-extension] downloading VSIX', downloadLogContext(download));
  const response = await desktopHttp(url, {
    headers: download.headers,
    signal: AbortSignal.timeout(60_000),
  });
  log.info('[vscode-extension] VSIX download response', {
    status: response.status,
    statusText: response.statusText,
    retriable: shouldRetryWithFallbackAuth(response.status),
    usedFallback: false,
  });
  if (
    response.ok ||
    !shouldRetryWithFallbackAuth(response.status) ||
    Object.keys(download.fallbackHeaders).length === 0
  ) {
    return response;
  }

  log.warn('[vscode-extension] retrying VSIX download with fallback auth', {
    firstStatus: response.status,
    fallbackAuthHeaderNames: Object.keys(download.fallbackHeaders),
  });
  const fallbackResponse = await desktopHttp(url, {
    headers: download.fallbackHeaders,
    signal: AbortSignal.timeout(60_000),
  });
  log.info('[vscode-extension] fallback VSIX download response', {
    status: fallbackResponse.status,
    statusText: fallbackResponse.statusText,
    usedFallback: true,
  });
  return fallbackResponse;
}

async function install(): Promise<ExtensionInstallResult> {
  const download = await resolveVscodeDownloadInfo();
  const { version, packageName } = download;
  const vscodeBinary = await detectEditor('vscode');
  log.info('[vscode-extension] install requested', {
    ...downloadLogContext(download),
    vscodeBinary,
  });
  if (!vscodeBinary || vscodeBinary.startsWith('__open_a:')) {
    log.warn('[vscode-extension] install blocked: VS Code CLI unavailable', {
      vscodeBinary,
    });
    return { ok: false, message: 'VS Code CLI is not available. Install the code command and try again.' };
  }
  const url = download.url;
  if (!url) {
    log.warn('[vscode-extension] install blocked: download URL unavailable', downloadLogContext(download));
    return { ok: false, message: 'GitLab package download URL is not configured.' };
  }

  try {
    const response = await fetchVsix(url, download);
    if (!response.ok) {
      log.warn('[vscode-extension] VSIX download failed', {
        status: response.status,
        statusText: response.statusText,
        ...downloadLogContext(download),
      });
      return { ok: false, message: `VSIX download failed: ${response.status} ${response.statusText}` };
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    const targetDir = join(tmpdir(), 'cairnly-onboarding');
    await mkdir(targetDir, { recursive: true });
    const vsixPath = join(targetDir, vscodeExtensionVsixFilename(packageName, version));
    await writeFile(vsixPath, bytes);
    log.info('[vscode-extension] VSIX downloaded', {
      bytes: bytes.byteLength,
      vsixPath,
    });
    return await runInstallVsix(vscodeBinary, vsixPath);
  } catch (error) {
    log.error('[vscode-extension] install failed', error);
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}

function runInstallVsix(vscodeBinary: string, vsixPath: string): Promise<ExtensionInstallResult> {
  log.info('[vscode-extension] running code installer', {
    vscodeBinary,
    vsixPath,
    args: ['--install-extension', '<vsixPath>', '--force'],
  });
  return runInstall(vscodeBinary, ['--install-extension', vsixPath, '--force'], {
    successMessage: 'Extension installed successfully.',
  });
}

export const vscodeExtension: ExtensionProvider = {
  id: 'vscode-extension',
  label: DEFAULT_LABEL,
  experimental: false,
  detect,
  install,
};
