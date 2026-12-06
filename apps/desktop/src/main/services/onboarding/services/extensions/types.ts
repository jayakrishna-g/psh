/**
 * Modular extension provider interface.
 *
 * Each optional extension (Cairnly CLI, VS Code, GitLab) implements
 * this interface so the extensions service can detect, install, and
 * report status uniformly.
 */

export type ExtensionStatus = 'installed' | 'not_installed' | 'outdated' | 'unavailable';

export type ExtensionDetectResult = {
  id: string;
  label: string;
  status: ExtensionStatus;
  version: string | null;
  detail: string;
  /** The shell command a user could run to install manually. */
  installCommand: string | null;
  /** Whether auto-install is possible in the current environment. */
  canInstall: boolean;
  /** Why auto-install is not possible, if applicable. */
  installBlockedReason?: string | null;
  /** Extra metadata for the renderer. */
  meta?: Record<string, unknown>;
};

export type ExtensionInstallResult = {
  ok: boolean;
  message: string;
};

export type ExtensionLoginResult = {
  ok: boolean;
  message: string;
  /** If set, renderer should open an embedded terminal with this command. */
  terminalCommand?: string;
};

export type ExtensionLoginStatus = {
  authenticated: boolean;
  detail: string;
  loginCommand: string | null;
  /** Whether login requires the CLI to be installed first. */
  blocked: boolean;
};

/**
 * Every extension module exports an object conforming to this interface.
 *
 * - `detect()` — checks whether the tool is installed and what version.
 * - `install()` — downloads / installs the tool.
 * - `loginStatus()` — (optional) checks auth state for tools that need login.
 * - `login()` — (optional) triggers the login flow.
 */
export type ExtensionProvider = {
  id: string;
  label: string;
  /** Whether this is an experimental/internal tool. */
  experimental: boolean;
  /** Detect current state of this extension. */
  detect(ctx: ExtensionContext): Promise<ExtensionDetectResult>;
  /** Install the extension. */
  install(ctx: ExtensionContext): Promise<ExtensionInstallResult>;
  /** Check login/auth status (only for tools that need it). */
  loginStatus?(ctx: ExtensionContext): Promise<ExtensionLoginStatus>;
  /** Trigger login flow (only for tools that need it). */
  login?(ctx: ExtensionContext): Promise<ExtensionLoginResult>;
};

/**
 * Shared context passed to every extension provider.
 */
export type ExtensionContext = Record<string, never>;
