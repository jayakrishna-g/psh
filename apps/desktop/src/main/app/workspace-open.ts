import { realpath, stat } from 'node:fs/promises';
import { isAbsolute, resolve, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { workspaceProtocolScheme } from 'cairnly-runtime-bindings/node';

export { buildWorkspaceDeepLink } from 'cairnly-runtime-bindings/node';
export { workspaceProtocolScheme };

export const OPEN_WORKSPACE_FLAG = '--open-workspace';

export function parseWorkspaceDeepLink(rawUrl: string, scheme: string): string | null {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }

  if (
    url.protocol.toLowerCase() !== `${scheme.toLowerCase()}:`
    || url.hostname !== 'open-workspace'
    || (url.pathname !== '' && url.pathname !== '/')
  ) {
    return null;
  }

  const workspacePath = url.searchParams.get('path')?.trim();
  return workspacePath && isAbsoluteOnAnyDesktopPlatform(workspacePath)
    ? workspacePath
    : null;
}

function parseFileUrl(rawValue: string): string | null {
  if (!rawValue.toLowerCase().startsWith('file:')) return null;
  try {
    return fileURLToPath(rawValue);
  } catch {
    return null;
  }
}

function isAbsoluteOnAnyDesktopPlatform(value: string): boolean {
  return isAbsolute(value) || win32.isAbsolute(value);
}

/**
 * Read a workspace request from Electron's launch arguments.
 *
 * Packaged Windows launches use `--open-workspace <path>`, protocol launches
 * pass a URL, and Linux desktop entries may pass either a file URL or an
 * absolute directory path through `%U`.
 */
export function parseWorkspaceOpenRequest(
  argv: string[],
  workingDirectory: string,
  scheme: string,
): string | null {
  const flagIndex = argv.indexOf(OPEN_WORKSPACE_FLAG);
  if (flagIndex >= 0) {
    const requestedPath = argv[flagIndex + 1]?.trim();
    return requestedPath ? resolve(workingDirectory, requestedPath) : null;
  }

  const inlineFlag = argv.find((arg) => arg.startsWith(`${OPEN_WORKSPACE_FLAG}=`));
  if (inlineFlag) {
    const requestedPath = inlineFlag.slice(OPEN_WORKSPACE_FLAG.length + 1).trim();
    return requestedPath ? resolve(workingDirectory, requestedPath) : null;
  }

  for (const arg of argv) {
    const deepLinkPath = parseWorkspaceDeepLink(arg, scheme);
    if (deepLinkPath) return deepLinkPath;

    const filePath = parseFileUrl(arg);
    if (filePath) return filePath;
  }

  const finalArgument = argv.at(-1);
  if (finalArgument && isAbsoluteOnAnyDesktopPlatform(finalArgument)) return finalArgument;

  return null;
}

export async function resolveWorkspaceDirectory(requestedPath: string): Promise<string> {
  const canonicalPath = await realpath(requestedPath);
  const metadata = await stat(canonicalPath);
  if (!metadata.isDirectory()) {
    throw new Error(`Workspace path is not a directory: ${requestedPath}`);
  }
  return canonicalPath;
}
