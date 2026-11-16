import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { AutostartStatus } from '../../shared/runtime-host-types.js';
import type { AutostartController } from './autostart.js';

const BACKGROUND_ARG = '--background';

export function createLinuxAutostartController(options: {
  appName: string;
  desktopFile: string;
  executablePath: string;
}): AutostartController {
  return {
    async status() {
      try {
        const content = await readFile(options.desktopFile, 'utf8');
        const hidden = /^Hidden\s*=\s*true\s*$/im.test(content);
        const enabledByDesktop = !/^X-GNOME-Autostart-enabled\s*=\s*false\s*$/im.test(content);
        const expectedExec = `Exec=${quoteDesktopExecArg(options.executablePath)} ${BACKGROUND_ARG}`;
        const pathMatches = content.split(/\r?\n/).includes(expectedExec);
        const disabledByOs = hidden || !enabledByDesktop;
        return {
          supported: true,
          registered: true,
          enabled: !disabledByOs && pathMatches,
          requiresApproval: false,
          pathMismatch: !disabledByOs && !pathMatches,
          detail: disabledByOs
            ? 'Startup is disabled in desktop settings.'
            : pathMatches
              ? null
              : 'The startup entry points to a different executable.',
        };
      } catch (error) {
        if (isMissingFileError(error)) {
          return {
            supported: true,
            registered: false,
            enabled: false,
            requiresApproval: false,
            pathMismatch: false,
            detail: null,
          };
        }
        throw error;
      }
    },

    async setEnabled(enabled) {
      if (!enabled) {
        await rm(options.desktopFile, { force: true });
        return await this.status();
      }
      await mkdir(dirname(options.desktopFile), { recursive: true });
      await writeFile(
        options.desktopFile,
        buildLinuxDesktopEntry(options.appName, options.executablePath),
        { encoding: 'utf8', mode: 0o600 },
      );
      return await this.status();
    },
  };
}

export function buildLinuxDesktopEntry(appName: string, executablePath: string): string {
  return [
    '[Desktop Entry]',
    'Type=Application',
    `Name=${escapeDesktopValue(appName)} Runtime`,
    `Comment=Keep the ${escapeDesktopValue(appName)} runtime available in the background`,
    `Exec=${quoteDesktopExecArg(executablePath)} ${BACKGROUND_ARG}`,
    'Terminal=false',
    'Hidden=false',
    'X-GNOME-Autostart-enabled=true',
    '',
  ].join('\n');
}

function quoteDesktopExecArg(value: string): string {
  return `"${value.replace(/([`"$\\])/g, '\\$1')}"`;
}

function escapeDesktopValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/\n/g, '\\n');
}

function isMissingFileError(error: unknown): boolean {
  return Boolean(
    error
    && typeof error === 'object'
    && 'code' in error
    && error.code === 'ENOENT',
  );
}
