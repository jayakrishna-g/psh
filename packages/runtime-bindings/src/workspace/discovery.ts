import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';

import type { ChatScope, ClientContext, WorkspaceSource } from '../core/types.js';

export type CairnlyConfig = {
  mcpConfigPath: string | null;
  instructions: string | null;
  instructionsPath: string | null;
  configRoot: string | null;
};

export type WorkspaceBinding = {
  cwd: string;
  workspaceRoot: string;
  configRoot: string | null;
  mcpConfigPath: string | null;
  instructionsPath: string | null;
  fingerprint: string;
  clientContext: ClientContext;
  scope: ChatScope;
};

/**
 * Walk up from `startDir` looking for `.cairnly/mcp.json`.
 *
 * Instructions are loaded from `.cairnly/Agents.md` (canonical) with
 * `.cairnly/instructions.md` as a legacy fallback.
 */
/**
 * Walk up from `startDir` looking for `.cairnly/mcp.json`.
 *
 * If `stopAt` is provided, the walk stops at that directory (inclusive)
 * and does not check parent directories above it. This prevents config
 * from a parent workspace leaking into child workspaces.
 */
export function findCairnlyConfig(startDir: string, stopAt?: string | null): CairnlyConfig {
  let current = resolve(startDir);
  const boundary = stopAt ? resolve(stopAt) : null;

  while (true) {
    const cairnlyMcp = join(current, '.cairnly', 'mcp.json');
    if (existsSync(cairnlyMcp)) {
      const instructionsPath = resolveInstructionsPath(current);
      return {
        mcpConfigPath: cairnlyMcp,
        instructions: instructionsPath ? loadInstructions(instructionsPath) : null,
        instructionsPath,
        configRoot: current,
      };
    }

    const legacyMcp = join(current, 'mcp.json');
    if (existsSync(legacyMcp)) {
      return {
        mcpConfigPath: legacyMcp,
        instructions: null,
        instructionsPath: null,
        configRoot: current,
      };
    }

    // Stop at the workspace root boundary — don't walk above it
    if (boundary && current === boundary) {
      break;
    }

    const parent = dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }

  return {
    mcpConfigPath: null,
    instructions: null,
    instructionsPath: null,
    configRoot: null,
  };
}

export function findGitRoot(startDir: string): string | null {
  let current = resolve(startDir);

  while (true) {
    const gitPath = join(current, '.git');
    if (existsSync(gitPath)) {
      return current;
    }

    const parent = dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }

  return null;
}

/**
 * Resolve the instructions file path.
 * `.cairnly/Agents.md` is canonical; `.cairnly/instructions.md` is the legacy fallback.
 */
function resolveInstructionsPath(root: string): string | null {
  const agentsMd = join(root, '.cairnly', 'Agents.md');
  if (existsSync(agentsMd)) {
    return agentsMd;
  }
  // Legacy fallback
  const instructionsMd = join(root, '.cairnly', 'instructions.md');
  if (existsSync(instructionsMd)) {
    return instructionsMd;
  }
  return null;
}

function loadInstructions(path: string): string | null {
  if (!existsSync(path)) {
    return null;
  }
  try {
    return readFileSync(path, 'utf-8');
  } catch {
    return null;
  }
}

function defaultSkillPaths(workspaceRoot: string, configRoot: string | null): string[] {
  const paths = [
    process.env.CODEX_HOME ? join(process.env.CODEX_HOME, 'skills') : join(homedir(), '.codex', 'skills'),
    join(workspaceRoot, '.cairnly', 'skills'),
  ];
  if (configRoot && configRoot !== workspaceRoot) {
    paths.push(join(configRoot, '.cairnly', 'skills'));
  }
  return Array.from(new Set(paths)).filter((path) => existsSync(path));
}

/**
 * Compute a fingerprint from mtimes of workspace config files.
 * Changes when `.cairnly/mcp.json`, `.cairnly/Agents.md`, or `.cairnly/skills/` are modified.
 */
export function computeFingerprint(binding: {
  workspaceRoot: string;
  mcpConfigPath: string | null;
  instructionsPath: string | null;
}): string {
  const parts: string[] = [];

  // MCP config mtime
  const mcpPath = binding.mcpConfigPath ?? join(binding.workspaceRoot, '.cairnly', 'mcp.json');
  parts.push(mtimeStr(mcpPath));

  // Instructions mtime (Agents.md or instructions.md)
  if (binding.instructionsPath) {
    parts.push(mtimeStr(binding.instructionsPath));
  } else {
    parts.push(mtimeStr(join(binding.workspaceRoot, '.cairnly', 'Agents.md')));
  }

  // Skills directory
  const skillsDir = join(binding.workspaceRoot, '.cairnly', 'skills');
  if (existsSync(skillsDir)) {
    try {
      for (const entry of readdirSync(skillsDir, { recursive: true })) {
        const fullPath = join(skillsDir, String(entry));
        try {
          const stat = statSync(fullPath);
          if (stat.isFile()) {
            parts.push(`${fullPath}:${stat.mtimeMs}`);
          }
        } catch {
          // Skip unreadable files
        }
      }
    } catch {
      parts.push('skills:error');
    }
  } else {
    parts.push('no-skills');
  }

  return simpleHash(parts.join('|'));
}

/** Simple string hash (djb2 variant). No node:crypto dependency. */
function simpleHash(input: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (h2 >>> 0).toString(16).padStart(8, '0') + (h1 >>> 0).toString(16).padStart(8, '0');
}

function mtimeStr(path: string): string {
  try {
    return `${path}:${statSync(path).mtimeMs}`;
  } catch {
    return `${path}:missing`;
  }
}

export function buildClientContext({
  hostClient,
  clientName,
  cwd,
  workspaceRoot,
  platform = process.platform,
  shell = process.env.SHELL ?? null,
  skillsPaths,
}: {
  hostClient: string;
  clientName?: string | null;
  cwd: string;
  workspaceRoot: string;
  platform?: string | null;
  shell?: string | null;
  skillsPaths?: string[] | null;
}): ClientContext {
  return {
    host_client: hostClient,
    client_name: clientName ?? null,
    cwd,
    workspace_roots: [workspaceRoot],
    platform,
    shell,
    sandbox_request: {
      mode: 'workspace',
      roots: [workspaceRoot],
      approval_policy: 'client',
    },
    skills_paths: Array.isArray(skillsPaths) ? skillsPaths : [],
  };
}

/**
 * Build a binding for a workspace whose filesystem belongs to another host.
 *
 * Remote paths must stay opaque to this process. Running them through
 * node:path.resolve or local config discovery would reinterpret POSIX paths on
 * Windows and could accidentally pick up config from the Desktop filesystem.
 * The remote runtime owns path expansion and workspace config discovery.
 */
export function resolveRemoteWorkspaceBinding({
  cwd,
  workspaceRoot = cwd,
  hostClient,
  clientName,
  platform,
  shell,
  workspaceKey,
  remoteHost,
  remoteUser,
  remotePort,
  remotePath = workspaceRoot,
}: {
  cwd: string;
  workspaceRoot?: string;
  hostClient: string;
  clientName?: string | null;
  platform: string | null;
  shell: string | null;
  workspaceKey: string;
  remoteHost: string;
  remoteUser: string;
  remotePort?: number | null;
  remotePath?: string | null;
}): WorkspaceBinding {
  const binding: WorkspaceBinding = {
    cwd,
    workspaceRoot,
    configRoot: null,
    mcpConfigPath: null,
    instructionsPath: null,
    fingerprint: '',
    clientContext: buildClientContext({
      hostClient,
      clientName,
      cwd,
      workspaceRoot,
      platform,
      shell,
      skillsPaths: [],
    }),
    scope: {
      kind: 'workspace',
      workspace_root: workspaceRoot,
      workspace_key: workspaceKey,
      workspace_source: 'ssh',
      host: remoteHost,
      user: remoteUser,
      port: typeof remotePort === 'number' ? remotePort : null,
      remote_path: remotePath,
    },
  };

  binding.fingerprint = simpleHash([
    'ssh',
    workspaceRoot,
    workspaceKey,
    remoteHost,
    remoteUser,
    String(remotePort ?? ''),
    remotePath ?? '',
    platform ?? '',
    shell ?? '',
  ].join('|'));
  return binding;
}

export function resolveWorkspaceBinding({
  cwd,
  workspaceRoot,
  hostClient,
  clientName,
  platform = process.platform,
  shell = process.env.SHELL ?? null,
  skillsPaths,
  workspaceKey,
  workspaceSource,
  remoteHost,
  remoteUser,
  remotePort,
  remotePath,
  preferGitRoot = false,
}: {
  cwd: string;
  workspaceRoot?: string | null;
  hostClient: string;
  clientName?: string | null;
  platform?: string | null;
  shell?: string | null;
  skillsPaths?: string[] | null;
  workspaceKey?: string | null;
  workspaceSource?: WorkspaceSource | null;
  remoteHost?: string | null;
  remoteUser?: string | null;
  remotePort?: number | null;
  remotePath?: string | null;
  preferGitRoot?: boolean;
}): WorkspaceBinding {
  const resolvedCwd = resolve(cwd);
  // When workspaceRoot is explicitly provided, scope config discovery to it
  const resolvedWorkspaceRoot = workspaceRoot ? resolve(workspaceRoot) : null;
  const gitRoot = preferGitRoot ? findGitRoot(resolvedCwd) : null;
  const config = findCairnlyConfig(resolvedCwd, resolvedWorkspaceRoot ?? gitRoot);
  const effectiveWorkspaceRoot = resolvedWorkspaceRoot ??
    resolve(gitRoot || config.configRoot || resolvedCwd);
  const resolvedSkillsPaths = skillsPaths ?? defaultSkillPaths(effectiveWorkspaceRoot, config.configRoot);
  const effectiveWorkspaceKey = workspaceKey ?? effectiveWorkspaceRoot;
  const effectiveWorkspaceSource = workspaceSource ?? (remoteHost ? 'ssh' : 'local');

  const binding = {
    cwd: resolvedCwd,
    workspaceRoot: effectiveWorkspaceRoot,
    configRoot: config.configRoot,
    mcpConfigPath: config.mcpConfigPath,
    instructionsPath: config.instructionsPath,
    fingerprint: '', // computed below
    clientContext: buildClientContext({
      hostClient,
      clientName,
      cwd: resolvedCwd,
      workspaceRoot: effectiveWorkspaceRoot,
      platform,
      shell,
      skillsPaths: resolvedSkillsPaths,
    }),
    scope: {
      kind: 'workspace' as const,
      workspace_root: effectiveWorkspaceRoot,
      workspace_key: effectiveWorkspaceKey,
      workspace_source: effectiveWorkspaceSource,
      host: remoteHost ?? null,
      user: remoteUser ?? null,
      port: typeof remotePort === 'number' ? remotePort : null,
      remote_path: remotePath ?? null,
    },
  };

  binding.fingerprint = computeFingerprint(binding);

  return binding;
}
