import * as pty from 'node-pty';
import { variant } from 'cairnly-runtime-bindings/node';
import { resolveSshExecutable } from '../pty/ssh-executable.js';
import { runtimeToolEnv } from '../runtime/runtime-paths.js';
import { TerminalSshSessionRegistry } from './terminal-session.js';
import { SessionCommandRunner } from './ssh-command-runner.js';
import { AuthenticationTerminalViews } from './authentication-views.js';

// Construction is inert. Only an explicit get() for an activated host starts SSH.
export const sshSessions = new TerminalSshSessionRegistry(() => ({
  executable: resolveSshExecutable(),
  runtimeLauncherRelativePath: `.${variant.dataDir}/runtime/bin/${variant.runtimeCommand}`,
  env: runtimeToolEnv() as Record<string, string>,
  spawn: pty.spawn,
}));

export const sshCommands = new SessionCommandRunner(sshSessions);
export const sshAuthenticationViews = new AuthenticationTerminalViews(sshSessions);
