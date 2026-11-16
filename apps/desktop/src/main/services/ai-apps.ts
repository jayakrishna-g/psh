/**
 * AI application detection and cross-app MCP configuration writer.
 *
 * Supports: Claude Code, Cursor, Codex CLI, Continue.dev
 * Each app uses a JSON config file with the same mcpServers shape.
 */

import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export type AiAppId = 'claude-code' | 'cursor' | 'codex' | 'continue';

export type AiApp = {
  id: AiAppId;
  name: string;
  icon: string;
  configPath: string;
  installed: boolean;
};

export type McpServerEntry = {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
};

type AppSpec = {
  name: string;
  icon: string;
  /** Directory that must exist for the app to be "installed" */
  configDir: string;
  /** Full path to the config file holding mcpServers */
  configFile: string;
  /** Top-level key in the JSON file that holds the server map */
  mcpKey: string;
};

const APP_SPECS: Record<AiAppId, AppSpec> = {
  'claude-code': {
    name: 'Claude Code',
    icon: '🤖',
    configDir: join(homedir(), '.claude'),
    configFile: join(homedir(), '.claude', 'settings.json'),
    mcpKey: 'mcpServers',
  },
  cursor: {
    name: 'Cursor',
    icon: '⚡',
    configDir: join(homedir(), '.cursor'),
    configFile: join(homedir(), '.cursor', 'mcp.json'),
    mcpKey: 'mcpServers',
  },
  codex: {
    name: 'Codex CLI',
    icon: '💡',
    configDir: join(homedir(), '.codex'),
    configFile: join(homedir(), '.codex', 'config.json'),
    mcpKey: 'mcpServers',
  },
  continue: {
    name: 'Continue.dev',
    icon: '🔷',
    configDir: join(homedir(), '.continue'),
    configFile: join(homedir(), '.continue', 'config.json'),
    mcpKey: 'mcpServers',
  },
};

// ── Helpers ──────────────────────────────────────────────────────────────────

async function readJsonFile(path: string): Promise<Record<string, unknown>> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
  } catch {
    return {};
  }
}

async function writeJsonFile(path: string, data: Record<string, unknown>): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(data, null, 2) + '\n', 'utf8');
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Detect which AI apps are installed (config directory present).
 */
export async function detectAiApps(): Promise<AiApp[]> {
  return await Promise.all(Object.entries(APP_SPECS).map(async ([id, spec]) => ({
    id: id as AiAppId,
    name: spec.name,
    icon: spec.icon,
    configPath: spec.configFile,
    installed: await pathExists(spec.configDir),
  })));
}

/**
 * Read the mcpServers map from an app's config file.
 */
export async function readAppMcpConfig(appId: AiAppId): Promise<Record<string, McpServerEntry>> {
  const spec = APP_SPECS[appId];
  const data = await readJsonFile(spec.configFile);
  const servers = data[spec.mcpKey];
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) return {};
  return servers as Record<string, McpServerEntry>;
}

/**
 * Install an MCP server entry into one or more target app config files.
 */
export async function installMcpToApps(
  appIds: AiAppId[],
  alias: string,
  entry: McpServerEntry,
): Promise<void> {
  for (const appId of appIds) {
    const spec = APP_SPECS[appId];
    const data = await readJsonFile(spec.configFile);
    const servers = (
      typeof data[spec.mcpKey] === 'object' && !Array.isArray(data[spec.mcpKey])
        ? data[spec.mcpKey]
        : {}
    ) as Record<string, McpServerEntry>;
    servers[alias] = entry;
    data[spec.mcpKey] = servers;
    await writeJsonFile(spec.configFile, data);
  }
}

/**
 * Remove an MCP server entry from a target app's config file.
 */
export async function uninstallMcpFromApp(appId: AiAppId, alias: string): Promise<void> {
  const spec = APP_SPECS[appId];
  const data = await readJsonFile(spec.configFile);
  const servers = (data[spec.mcpKey] ?? {}) as Record<string, McpServerEntry>;
  delete servers[alias];
  data[spec.mcpKey] = servers;
  await writeJsonFile(spec.configFile, data);
}

/**
 * Return which installed apps already have the given alias configured.
 */
export async function getInstalledAppsForAlias(alias: string): Promise<AiAppId[]> {
  const installed = (await detectAiApps()).filter((app) => app.installed);
  const configured = await Promise.all(installed.map(async (app) => ({
    id: app.id,
    hasAlias: alias in (await readAppMcpConfig(app.id)),
  })));
  return configured.filter((app) => app.hasAlias).map((app) => app.id);
}
