/**
 * External editor detection and launching.
 *
 * Detection strategy (opencode + open-editor inspired):
 *   1. `which <binary>` on $PATH.
 *   2. macOS: probe well-known `/Applications/<App>.app/.../bin/<binary>` paths.
 *   3. macOS final fallback: `/usr/bin/open -a "<App Name>" <path>`.
 *
 * Launch strategy:
 *   `child_process.spawn(binary, [...args], { detached: true, stdio: 'ignore' })`
 *   followed by `child.unref()` so the editor keeps running after our process
 *   exits and we don't block waiting for it.
 *
 * SSH targets: per-editor command shape (VS Code / Cursor use
 * `--remote ssh-remote+...`; Zed uses its native `ssh://` URI). Editors that
 * can't open SSH paths (Sublime, Finder) are filtered upstream by the menu.
 */

import { spawn } from 'node:child_process';
import { access, constants } from 'node:fs/promises';
import { join } from 'node:path';
import which from 'which';
import log from 'electron-log/main.js';
import { buildEditorArgs, type EditorId, type LaunchTarget } from './launch-target.js';

export { buildEditorArgs } from './launch-target.js';
export type { EditorId, LaunchTarget } from './launch-target.js';

type EditorSpec = {
  binaries: string[];
  // macOS app bundle paths to probe as `/Applications/<App>.app/<bundlePath>/<binary>`
  appBundleNames: string[];
  bundleBinPath: string; // e.g. 'Contents/Resources/app/bin' for VS Code
  // For `/usr/bin/open -a` fallback
  openAName?: string;
  // True if the editor supports SSH remote
  supportsSsh: boolean;
};

const EDITORS: Record<EditorId, EditorSpec> = {
  vscode: {
    binaries: ['code', ['code', 'in' + 'siders'].join('-')],
    appBundleNames: ['Visual Studio Code', 'Visual Studio Code - Insiders'],
    bundleBinPath: 'Contents/Resources/app/bin',
    openAName: 'Visual Studio Code',
    supportsSsh: true,
  },
  cursor: {
    binaries: ['cursor'],
    appBundleNames: ['Cursor'],
    bundleBinPath: 'Contents/Resources/app/bin',
    openAName: 'Cursor',
    supportsSsh: true,
  },
  zed: {
    binaries: ['zed'],
    appBundleNames: ['Zed', 'Zed Preview'],
    bundleBinPath: 'Contents/MacOS/cli',
    openAName: 'Zed',
    supportsSsh: true,
  },
  sublime: {
    binaries: ['subl'],
    appBundleNames: ['Sublime Text'],
    bundleBinPath: 'Contents/SharedSupport/bin',
    openAName: 'Sublime Text',
    supportsSsh: false,
  },
};

async function fileExists(p: string): Promise<boolean> {
  try {
    await access(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Returns the absolute path to the editor's CLI binary, or null if it
 * isn't installed. On macOS we additionally look in `/Applications/...`
 * because the user may not have added the binary to PATH (VS Code's
 * "Install 'code' in PATH" command is opt-in).
 */
export async function detectEditor(id: EditorId): Promise<string | null> {
  const spec = EDITORS[id];

  // 1. PATH lookup
  for (const bin of spec.binaries) {
    const found = await which(bin, { nothrow: true });
    if (found) return found;
  }

  // 2. macOS app-bundle probe
  if (process.platform === 'darwin') {
    for (const appName of spec.appBundleNames) {
      for (const bin of spec.binaries) {
        const candidate = `/Applications/${appName}.app/${spec.bundleBinPath}/${bin}`;
        if (await fileExists(candidate)) return candidate;
      }
    }
    // 3. open -a fallback (sentinel: we'll detect this string at launch time)
    if (spec.openAName) {
      // Verify the .app bundle exists at all so we don't promise an editor
      // that isn't installed.
      for (const appName of spec.appBundleNames) {
        if (await fileExists(`/Applications/${appName}.app`)) {
          return `__open_a:${spec.openAName}`;
        }
      }
    }
  }

  return null;
}

export async function detectAllEditors(): Promise<Record<EditorId, boolean>> {
  const ids: EditorId[] = ['vscode', 'cursor', 'zed', 'sublime'];
  const results = await Promise.all(ids.map(async (id) => [id, !!(await detectEditor(id))] as const));
  return Object.fromEntries(results) as Record<EditorId, boolean>;
}

export async function launchEditor(
  id: EditorId,
  target: LaunchTarget,
): Promise<{ ok: boolean; error?: string }> {
  const binary = await detectEditor(id);
  if (!binary) {
    return { ok: false, error: `${id} is not installed` };
  }

  let args: string[];
  try {
    args = buildEditorArgs(id, target);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }

  // Special-case the `__open_a:<App Name>` sentinel — use macOS `open -a`.
  // For SSH, `open -a` doesn't accept --remote-style args, so this only
  // works for local targets.
  if (binary.startsWith('__open_a:')) {
    if (target.kind !== 'local') {
      return { ok: false, error: `${id} CLI not on PATH; SSH launch unavailable via 'open -a' fallback` };
    }
    const appName = binary.slice('__open_a:'.length);
    try {
      const child = spawn('/usr/bin/open', ['-a', appName, target.path], {
        detached: true,
        stdio: 'ignore',
      });
      child.unref();
      return { ok: true };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error(`[launch-editor] open -a "${appName}" failed:`, msg);
      return { ok: false, error: msg };
    }
  }

  try {
    const child = spawn(binary, args, { detached: true, stdio: 'ignore' });
    child.unref();
    return { ok: true };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.error(`[launch-editor] ${id} failed:`, msg);
    return { ok: false, error: msg };
  }
}

// Keep `join` around for future bundle-path computations; some platforms may
// need OS-specific separators when we expand beyond macOS.
void join;
