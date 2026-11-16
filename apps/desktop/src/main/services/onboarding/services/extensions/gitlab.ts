import type {
  ExtensionProvider,
  ExtensionDetectResult,
  ExtensionInstallResult,
  ExtensionLoginStatus,
  ExtensionLoginResult,
} from './types.js';
import {
  buildBrewInstallCommand,
  buildGitLabLoginCommand,
  captureCommand,
  commandVersion,
  findCommand,
  gitLabHost,
  gitLabInstaller,
  runInstall,
} from '../../utils/commands.js';

const GITLAB_COMMAND = 'glab';

async function checkGitLabAuth(
  glabPath: string | null,
  host: string | null,
): Promise<{ authenticated: boolean; detail: string | null }> {
  if (!glabPath) return { authenticated: false, detail: null };
  const args = host ? ['auth', 'status', '--hostname', host] : ['auth', 'status'];
  const result = await captureCommand(glabPath, args, 10_000);
  const text = `${result.stdout}\n${result.stderr}`.trim();
  const detail = text.split(/\r?\n/).find((line) => line.trim().length > 0)?.trim() ?? null;
  return { authenticated: result.ok, detail };
}

async function detect(): Promise<ExtensionDetectResult> {
  const commandPath = await findCommand(GITLAB_COMMAND);
  const installer = await gitLabInstaller(GITLAB_COMMAND);
  const installCommand = installer?.display ?? buildBrewInstallCommand(GITLAB_COMMAND);

  return {
    id: 'gitlab-cli',
    label: 'GitLab CLI',
    status: commandPath ? 'installed' : 'not_installed',
    version: commandPath ? await commandVersion(commandPath) : null,
    detail: commandPath ? 'GitLab CLI is installed.' : 'glab was not found on PATH.',
    installCommand,
    canInstall: Boolean(installer),
    installBlockedReason: installer ? null : 'Homebrew or winget is required.',
    meta: { commandPath },
  };
}

async function install(): Promise<ExtensionInstallResult> {
  const installer = await gitLabInstaller(GITLAB_COMMAND);
  if (!installer) {
    return { ok: false, message: 'Homebrew or winget is required to install the GitLab CLI.' };
  }
  return runInstall(installer.command, installer.args);
}

async function loginStatus(): Promise<ExtensionLoginStatus> {
  const commandPath = await findCommand(GITLAB_COMMAND);
  const host = gitLabHost();
  const auth = await checkGitLabAuth(commandPath, host);
  const loginCommand = buildGitLabLoginCommand(host);

  return {
    authenticated: auth.authenticated,
    detail: auth.authenticated
      ? auth.detail ?? 'GitLab CLI is authenticated.'
      : commandPath
        ? 'Run GitLab login in the terminal, then check status.'
        : 'Install the GitLab CLI before logging in.',
    loginCommand,
    blocked: !commandPath,
  };
}

async function login(): Promise<ExtensionLoginResult> {
  const status = await loginStatus();
  return {
    ok: true,
    message: 'Run the GitLab login command in the terminal, then check status.',
    terminalCommand: status.loginCommand ?? buildGitLabLoginCommand(gitLabHost()),
  };
}

export const gitlabExtension: ExtensionProvider = {
  id: 'gitlab-cli',
  label: 'GitLab CLI',
  experimental: true,
  detect,
  install,
  loginStatus,
  login,
};
