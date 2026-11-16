import { existsSync } from 'node:fs';
import { resolveCommandCandidate } from './command-candidate.js';
import { copyFile, link, mkdir, readdir, rm, symlink, unlink } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import type { ManagedToolName } from './inventory.js';
import { ToolchainInventory } from './inventory.js';
import { runtimeToolchainPaths, type RuntimeToolchainPathOptions } from './paths.js';
import { currentToolchainTargetString, splitToolchainTarget } from './targets.js';

const require = createRequire(import.meta.url);

export type ToolchainCommandName =
  | 'uv'
  | 'uvx'
  | 'node'
  | 'npm'
  | 'npx'
  | 'git'
  | 'python3';

export type AggregatorEntry = {
  link: string;
  candidates: string[];
};

export const DEFAULT_TOOLCHAIN_RESOLVERS: Partial<Record<ManagedToolName, AggregatorEntry[]>> = {
  uv: [
    { link: 'uv', candidates: ['uv', 'bin/uv'] },
    { link: 'uvx', candidates: ['uvx', 'bin/uvx'] },
  ],
  node: [
    { link: 'node', candidates: ['bin/node'] },
    { link: 'npm', candidates: ['bin/npm'] },
    { link: 'npx', candidates: ['bin/npx'] },
  ],
  git: [
    { link: 'git', candidates: ['bin/git', 'git'] },
  ],
  python: [
    { link: 'python3', candidates: ['python/bin/python3', 'bin/python3'] },
  ],
};

export function defaultToolchainResolversForTarget(
  target: string = currentToolchainTargetString(),
): Partial<Record<ManagedToolName, AggregatorEntry[]>> {
  if (isWindowsTarget(target)) {
    return {
      uv: [
        { link: 'uv.exe', candidates: ['uv.exe', 'bin/uv.exe'] },
        { link: 'uvx.exe', candidates: ['uvx.exe', 'bin/uvx.exe'] },
      ],
      node: [
        { link: 'node.exe', candidates: ['node.exe', 'bin/node.exe'] },
        { link: 'npm.cmd', candidates: ['npm.cmd', 'bin/npm.cmd'] },
        { link: 'npx.cmd', candidates: ['npx.cmd', 'bin/npx.cmd'] },
      ],
      git: [
        { link: 'git.cmd', candidates: ['cmd/git.exe', 'bin/git.exe', 'git.exe'] },
      ],
      python: [
        { link: 'python3.cmd', candidates: ['python/python.exe', 'python.exe', 'bin/python.exe', 'bin/python3.exe'] },
      ],
    };
  }
  return DEFAULT_TOOLCHAIN_RESOLVERS;
}

export function commandNameForToolchainTarget(
  command: ToolchainCommandName,
  target: string = currentToolchainTargetString(),
): string {
  if (!isWindowsTarget(target)) return command;
  switch (command) {
    case 'uv':
    case 'uvx':
    case 'node':
      // Native binaries (linked directly), not .cmd shims.
      return `${command}.exe`;
    case 'git':
    case 'python3':
    case 'npm':
    case 'npx':
      return `${command}.cmd`;
    default:
      return command;
  }
}

export async function rebuildToolchainLib(
  inventory: ToolchainInventory,
  resolvers?: Partial<Record<ManagedToolName, AggregatorEntry[]>>,
  options: RuntimeToolchainPathOptions & { target?: string } = {},
): Promise<void> {
  const target = options.target ?? currentToolchainTargetString();
  // Default from the target, not the host: link names differ per platform.
  resolvers ??= defaultToolchainResolversForTarget(target);
  const paths = runtimeToolchainPaths(options);
  await mkdir(paths.libDir, { recursive: true });

  const want = new Map<string, string>();
  const snapshot = await inventory.read();
  for (const [name, entry] of Object.entries(snapshot.binaries)) {
    if (!entry) continue;
    const resolver = resolvers[name as ManagedToolName];
    if (!resolver) continue;
    const installDir = join(paths.versionsDir, name, entry.version);
    if (!existsSync(installDir)) continue;
    for (const r of resolver) {
      const resolved = await resolveCommandCandidate(installDir, r.candidates);
      if (resolved) want.set(r.link, resolved);
    }
  }

  const keep = new Set(want.keys());

  let existing: string[] = [];
  try {
    existing = await readdir(paths.libDir);
  } catch {
    existing = [];
  }
  for (const file of existing) {
    if (!keep.has(file)) {
      await rm(join(paths.libDir, file), { force: true }).catch(() => undefined);
    }
  }

  for (const [linkName, targetPath] of want.entries()) {
    await linkManagedCommand(join(paths.libDir, linkName), targetPath, target);
  }

  // Older builds published a credential shim in a sibling `toolchain/shell`
  // directory; that tool is gone, so drop the leftovers.
  await rm(join(paths.libDir, '..', 'shell'), { recursive: true, force: true }).catch(() => undefined);
}

export async function resolveManagedToolPath(
  inventory: ToolchainInventory,
  name: ManagedToolName,
  command: ToolchainCommandName,
  options: RuntimeToolchainPathOptions & { target?: string } = {},
): Promise<string | null> {
  const target = options.target ?? currentToolchainTargetString();
  const entry = await inventory.getEntry(name);
  if (!entry) return null;
  const installDir = join(runtimeToolchainPaths(options).versionsDir, name, entry.version);
  const resolvers = defaultToolchainResolversForTarget(target)[name];
  const linkName = commandNameForToolchainTarget(command, target);
  const candidates = resolvers?.find((r) => r.link === linkName)?.candidates ?? [];
  return resolveCommandCandidate(installDir, candidates);
}

export function toolchainCommandPath(
  command: ToolchainCommandName,
  options: RuntimeToolchainPathOptions & { target?: string } = {},
): string {
  const target = options.target ?? currentToolchainTargetString();
  return join(runtimeToolchainPaths(options).libDir, commandNameForToolchainTarget(command, target));
}

export async function linkManagedCommand(linkPath: string, target: string, toolchainTarget: string): Promise<void> {
  await unlink(linkPath).catch(() => undefined);
  if (isWindowsTarget(toolchainTarget)) {
    if (linkPath.endsWith('.cmd') || linkPath.endsWith('.bat')) {
      const cmdShim = require('cmd-shim') as (from: string, to: string) => Promise<void>;
      await cmdShim(target, linkPath.slice(0, -'.cmd'.length));
      return;
    }
    await link(target, linkPath).catch(async () => {
      await copyFile(target, linkPath);
    });
    return;
  }
  await symlink(target, linkPath);
}

function isWindowsTarget(target: string): boolean {
  return splitToolchainTarget(target).platform === 'win32';
}
