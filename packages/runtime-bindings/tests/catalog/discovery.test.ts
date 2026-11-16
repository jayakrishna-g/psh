import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { findZodConfig } from '../../src/workspace/discovery.js';
import { findGitRoot, resolveWorkspaceBinding } from '../../src/workspace/discovery.js';

test('findZodConfig discovers .zod config and instructions while walking upward', () => {
  const root = mkdtempSync(join(tmpdir(), 'zod-config-'));
  const project = join(root, 'workspace');
  const nested = join(project, 'src', 'feature');
  mkdirSync(join(project, '.zod'), { recursive: true });
  mkdirSync(nested, { recursive: true });
  writeFileSync(join(project, '.zod', 'mcp.json'), '{"mcpServers":{}}');
  writeFileSync(join(project, '.zod', 'instructions.md'), 'workspace rules');

  try {
    assert.deepEqual(findZodConfig(nested), {
      mcpConfigPath: join(project, '.zod', 'mcp.json'),
      instructions: 'workspace rules',
      instructionsPath: join(project, '.zod', 'instructions.md'),
      configRoot: project,
    });
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test('findZodConfig falls back to plain mcp.json and null instructions', () => {
  const root = mkdtempSync(join(tmpdir(), 'zod-config-'));
  const project = join(root, 'workspace');
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, 'mcp.json'), '{"mcpServers":{}}');

  try {
    assert.deepEqual(findZodConfig(project), {
      mcpConfigPath: join(project, 'mcp.json'),
      instructions: null,
      instructionsPath: null,
      configRoot: project,
    });
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test('findGitRoot discovers repository roots without shelling out to git', () => {
  const root = mkdtempSync(join(tmpdir(), 'zod-git-root-'));
  const repo = join(root, 'repo');
  const nested = join(repo, 'packages', 'cli');
  mkdirSync(join(repo, '.git'), { recursive: true });
  mkdirSync(nested, { recursive: true });

  try {
    assert.equal(findGitRoot(nested), repo);
    const binding = resolveWorkspaceBinding({
      cwd: nested,
      hostClient: 'cli',
      preferGitRoot: true,
    });
    assert.equal(binding.cwd, nested);
    assert.equal(binding.workspaceRoot, repo);
    assert.equal(binding.scope.workspace_key, repo);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});
