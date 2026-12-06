import { SSH_AUTHENTICATION_READY_SEQUENCE, type PtyTarget } from '../../shared/terminal-types.js';
import {
  controlMasterArgs,
  sshCompressionArgs,
  sshKeepAliveArgs,
} from '../ssh/controlmaster.js';
import { resolveSshExecutable } from './ssh-executable.js';

export type PtySpawnSpec = {
  command: string;
  args: string[];
  cwd: string;
};

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function printfOctal(value: string): string {
  return Array.from(Buffer.from(value, 'utf8'))
    .map((byte) => `\\${byte.toString(8).padStart(3, '0')}`)
    .join('');
}

/**
 * The working directory to start a terminal in.
 *
 * `HOME` is a POSIX variable. Windows does not set it, so `env.HOME || '/'`
 * resolved to `/` there — a directory that does not exist — and the PTY died
 * before `ssh` ever ran. That is the whole of "SSH exited with code -1" on
 * Windows: no password prompt, no OpenSSH error, no output at all, because
 * OpenSSH was never started. The same host connects fine from PowerShell.
 *
 * Falls back through the variables Windows actually sets, then to the system
 * drive, which always exists.
 */
export function terminalHomeDirectory(
  env: NodeJS.ProcessEnv = process.env,
  platform: string = process.platform,
): string {
  if (platform === 'win32') {
    if (env.USERPROFILE) return env.USERPROFILE;
    if (env.HOMEDRIVE && env.HOMEPATH) return `${env.HOMEDRIVE}${env.HOMEPATH}`;
    return env.SystemDrive ? `${env.SystemDrive}\\` : 'C:\\';
  }
  return env.HOME || '/';
}

/**
 * Build the process invocation for a local shell or a constrained SSH PTY.
 *
 * `sshCommand` is injected so this stays a pure function under test while the
 * real one touches the filesystem — see ssh-executable.ts for why a bare
 * `ssh` cannot be handed to node-pty on Windows.
 */
export function buildPtySpawnSpec(
  target: PtyTarget,
  env: NodeJS.ProcessEnv = process.env,
  platform: string = process.platform,
  sshCommand: string = resolveSshExecutable(env, platform),
): PtySpawnSpec {
  const home = terminalHomeDirectory(env, platform);
  const defaultShell = platform === 'win32'
    ? 'powershell.exe'
    : env.SHELL || '/bin/zsh';

  if (target.type === 'ssh') {
    const sshTarget = target.configAlias || (target.user ? `${target.user}@${target.host}` : target.host);
    const args = [
      '-tt',
      ...(target.sessionMode === 'authentication' ? ['-o', 'BatchMode=no'] : []),
      // Keep the user's OpenSSH host-key policy intact. An accepted host key
      // is written to the normal known_hosts file; Cairnly does not shadow it.
      ...sshKeepAliveArgs(),
      ...sshCompressionArgs(),
      ...controlMasterArgs({ target: sshTarget, identityFile: target.identityFile }),
    ];
    if (target.identityFile) args.push('-i', target.identityFile.replace(/^~/, home));
    if (target.port && target.port !== 22) args.push('-p', String(target.port));
    args.push('--', sshTarget);

    if (target.sessionMode === 'authentication') {
      const readySequence = printfOctal(SSH_AUTHENTICATION_READY_SEQUENCE);
      args.push(`stty -echo 2>/dev/null || true; printf '${readySequence}'; exec cat >/dev/null`);
    } else {
      args.push(target.cwd
        ? `cd ${shellQuote(target.cwd)} && exec \${SHELL:-/bin/zsh} -il`
        : 'exec ${SHELL:-/bin/zsh} -il');
    }
    return { command: sshCommand, args, cwd: home };
  }

  return { command: defaultShell, args: [], cwd: target.cwd || home };
}
