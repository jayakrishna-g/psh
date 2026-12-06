import { spawn } from 'node:child_process';
import process from 'node:process';

export * from 'cairnly-runtime-bindings/api';

export async function runExternalUrlLauncher(file: string, args: string[]): Promise<boolean> {
  return await new Promise((resolveOpen) => {
    let settled = false;
    const settle = (opened: boolean): void => {
      if (settled) return;
      settled = true;
      resolveOpen(opened);
    };

    try {
      const child = spawn(file, args, {
        stdio: 'ignore',
        windowsHide: true,
      });
      child.once('error', () => settle(false));
      child.once('close', (exitCode) => settle(exitCode === 0));
    } catch {
      settle(false);
    }
  });
}

export async function openExternalUrl(url: string): Promise<boolean> {
  const command =
    process.platform === 'darwin'
      ? { file: 'open', args: [url] }
      : process.platform === 'win32'
        ? { file: 'cmd.exe', args: ['/d', '/s', '/c', 'start', '', url] }
        : { file: 'xdg-open', args: [url] };

  return await runExternalUrlLauncher(command.file, command.args);
}
