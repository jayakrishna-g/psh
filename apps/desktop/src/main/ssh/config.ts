/**
 * SSH config resolver — uses `ssh -G` to ask the system ssh client what it
 * would do for a given host alias.
 *
 * The previous implementation hand-parsed `~/.ssh/config` with a regex,
 * which silently dropped Include directives, Match blocks, ProxyJump,
 * ControlPath patterns, IdentityFile expansion, and certificate auth.
 * Asking `ssh -G <alias>` returns the *resolved* config — everything
 * `ssh` itself would use to connect — so we get all of that for free.
 *
 * Two functions:
 *   - listSshAliases(): scan ~/.ssh/config for top-level Host stanzas. Used
 *     to populate the picker dropdown. Wildcard hosts are skipped.
 *   - resolveSshHost(alias): shell out to `ssh -G <alias>` and parse the
 *     key=value output. Returns the same shape as before.
 *
 * Reads only — never writes.
 */

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import electron from 'electron';
import { isValidSshConfigAlias } from './validation.js';

const execFileAsync = promisify(execFile);

type ElectronWithApp = {
  app?: {
    getPath?: (name: 'home') => string;
  };
};

export type SSHHost = {
  name: string;        // Host alias (e.g. "dev-server")
  hostname: string;    // HostName value (actual address)
  user: string | null; // User value
  port: number;        // Port value (default 22)
  identityFile: string | null;
};

/** Resolve the user home directory: Electron app path > $HOME > $USER_HOME > os.homedir() */

/** Resolve a leading `~` so existence checks match what ssh will open. */
function expandHome(filePath: string): string {
  if (filePath === '~') return homedir();
  if (filePath.startsWith('~/')) return join(homedir(), filePath.slice(2));
  return filePath;
}

function getUserHome(): string {
  try {
    const electronApp = typeof electron === 'object' && electron !== null
      ? (electron as ElectronWithApp).app
      : null;
    const electronHome = electronApp?.getPath?.('home');
    if (electronHome) return electronHome;
  } catch {
    // app may not be ready yet
  }
  return process.env.HOME ?? process.env.USER_HOME ?? homedir();
}

export function defaultSSHConfigPath(): string {
  return join(getUserHome(), '.ssh', 'config');
}

/**
 * Scan `~/.ssh/config` for top-level `Host` aliases. This is the only thing
 * we still read the config file for — to populate the picker dropdown with
 * the names the user has saved. Anything else (HostName, IdentityFile,
 * ProxyJump, ControlPath, Match blocks, Include) goes through `ssh -G`.
 *
 * Wildcard hosts (containing `*`) are skipped — they're patterns, not
 * connectable aliases.
 */
export async function listSshAliases(configPath?: string): Promise<string[]> {
  const resolvedPath = configPath ?? defaultSSHConfigPath();
  let content: string;
  try {
    content = await readFile(resolvedPath, 'utf-8');
  } catch {
    return [];
  }

  const aliases: string[] = [];
  for (const rawLine of content.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    // Match `Host <name1> [<name2> ...]` — case-insensitive on the keyword.
    const match = /^Host\s+(.+)$/i.exec(line);
    if (!match) continue;
    const names = match[1].split(/\s+/);
    for (const name of names) {
      if (
        !name
        || name.includes('*')
        || name.includes('?')
        || !isValidSshConfigAlias(name)
      ) continue;
      aliases.push(name);
    }
  }
  return aliases;
}

/**
 * Ask the system `ssh` client to resolve an alias's effective configuration
 * via `ssh -G <alias>`. Output is one `key value` per line. We extract the
 * fields the picker UI cares about; the underlying tunnel manager passes the
 * alias directly to `ssh` and lets it resolve everything else (ProxyJump,
 * ControlMaster, certificate auth, agent forwarding, etc).
 *
 * Returns null if `ssh -G` fails (alias unknown, ssh not installed, etc).
 */
export async function resolveSshHost(alias: string, timeoutMs = 5_000): Promise<SSHHost | null> {
  if (!isValidSshConfigAlias(alias) || alias.includes('*') || alias.includes('?')) {
    return null;
  }
  let stdout: string;
  try {
    const result = await execFileAsync('ssh', ['-G', '--', alias], {
      encoding: 'utf-8',
      timeout: timeoutMs,
      maxBuffer: 1024 * 1024,
    });
    stdout = result.stdout;
  } catch {
    return null;
  }
  if (!stdout) return null;

  // Parse `key value` lines into a map. `ssh -G` lowercases keys.
  const fields = new Map<string, string>();
  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const spaceIdx = line.indexOf(' ');
    if (spaceIdx <= 0) continue;
    const key = line.slice(0, spaceIdx).toLowerCase();
    const value = line.slice(spaceIdx + 1).trim();
    if (!fields.has(key)) {
      // ssh -G can repeat some keys (identityfile, etc); take the first.
      fields.set(key, value);
    }
  }

  const hostname = fields.get('hostname') ?? alias;
  const user = fields.get('user') ?? null;
  const portRaw = fields.get('port');
  const port = portRaw ? parseInt(portRaw, 10) || 22 : 22;
  // ssh_config commonly names a key that is not on this machine (a shared or
  // copied config, or one written for a different laptop). Passing it through
  // makes ssh hard-fail with "Identity file ... not accessible" instead of
  // falling back to the agent or its default keys — which is why connecting
  // worked on some hosts and not others. Only advertise a key that exists.
  const identityFileRaw = fields.get('identityfile') ?? null;
  const identityFile =
    identityFileRaw && existsSync(expandHome(identityFileRaw)) ? identityFileRaw : null;

  return {
    name: alias,
    hostname,
    user,
    port,
    identityFile,
  };
}

/**
 * Convenience wrapper: scan `~/.ssh/config` for aliases and resolve each via
 * `ssh -G`. Aliases that fail to resolve are skipped (e.g., commented-out
 * lines that snuck through, or hosts deleted from a referenced Include file).
 */
export async function parseSSHConfig(configPath?: string): Promise<SSHHost[]> {
  const aliases = await listSshAliases(configPath);
  const hosts: SSHHost[] = [];
  for (const alias of aliases) {
    const resolved = await resolveSshHost(alias);
    if (resolved != null) {
      hosts.push(resolved);
    }
  }
  return hosts;
}
