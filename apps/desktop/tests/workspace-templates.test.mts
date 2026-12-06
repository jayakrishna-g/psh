import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  writeExplorationWorkspaceTemplate,
} from '../src/main/workspace-templates/exploration/index.ts';
import {
  installWorkspaceTemplateSkills,
  parseWorkspaceTemplateSkillsManifest,
  SKILL_INSTALL_TIMEOUT_MS,
} from '../src/main/workspace-templates/exploration/skills.ts';

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const MARKETPLACE_TEMPLATE_ROOT = join(
  REPO_ROOT,
  'data',
  'workspace-templates',
);
// The marketplace workspace-template catalog (data/workspace-templates/<Name>)
// ships with the hosted marketplace, not with this repository, which carries
// only the runtime bundle's General template.
const needsCatalog = {
  skip: existsSync(join(MARKETPLACE_TEMPLATE_ROOT, 'data.json'))
    ? false
    : 'needs the marketplace workspace-template catalog (data/workspace-templates), which ships with the hosted services',
};

async function writeMarketplaceSkillsManifest(workspaceRoot: string, templateDirName: string): Promise<void> {
  await mkdir(join(workspaceRoot, '.cairnly'), { recursive: true });
  const manifest = await readFile(join(MARKETPLACE_TEMPLATE_ROOT, templateDirName, 'skills.json'), 'utf8');
  await writeFile(join(workspaceRoot, '.cairnly', 'skills.json'), manifest, 'utf8');
}

test('exploration workspace templates are applied through the runtime', async () => {
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'cairnly-template-'));
  const calls: Array<{ runtimeUrl: string; path: string; options?: { method?: string; body?: unknown } }> = [];
  const result = await writeExplorationWorkspaceTemplate(workspaceRoot, 'presentation', {
    runtimeUrl: 'http://runtime.test',
    applyTemplate: async (runtimeUrl, path, options) => {
      calls.push({ runtimeUrl, path, options });
      return {
        ok: true,
        files: [join(workspaceRoot, '.cairnly', 'Agents.md')],
      };
    },
  });

  assert.deepEqual(result, {
    ok: true,
    files: [join(workspaceRoot, '.cairnly', 'Agents.md')],
  });
  assert.deepEqual(calls, [{
    runtimeUrl: 'http://runtime.test',
    path: '/api/workspace-templates/exploration/apply',
    options: {
      method: 'POST',
      body: {
        category: 'presentation',
        workspace_root: workspaceRoot,
      },
    },
  }]);
});

test('admin-published template categories pass through the Desktop runtime bridge', async () => {
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'cairnly-template-admin-'));
  const calls: Array<{ path: string; options?: { method?: string; body?: unknown } }> = [];

  await writeExplorationWorkspaceTemplate(workspaceRoot, 'data-analysis', {
    runtimeUrl: 'http://runtime.test',
    applyTemplate: async (_runtimeUrl, path, options) => {
      calls.push({ path, options });
      return { ok: true, files: [] };
    },
  });

  assert.deepEqual(calls[0], {
    path: '/api/workspace-templates/exploration/apply',
    options: {
      method: 'POST',
      body: {
        category: 'data-analysis',
        workspace_root: workspaceRoot,
      },
    },
  });
});

// Before a template's skills are approved in the Marketplace, the reviewed
// install answers skill_not_available and the installer falls back to the
// entry's legacy fields. These tests pin that dual-run fallback.
type InstallFn = (runtimeUrl: string, path: string, options: { method?: string; body?: unknown }) => Promise<unknown>;
function legacyOnlyInstall(recordLegacy: InstallFn): InstallFn {
  return async (runtimeUrl, path, options) => {
    if ((options.body as Record<string, unknown>).skill_id) {
      throw Object.assign(new Error('not approved yet'), { code: 'skill_not_available' });
    }
    return recordLegacy(runtimeUrl, path, options);
  };
}

test('workspace template skills manifest installs referenced marketplace skills into the workspace', needsCatalog, async () => {
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'cairnly-template-skills-'));
  await writeMarketplaceSkillsManifest(workspaceRoot, 'AcademicResearch');

  const calls: Array<{ runtimeUrl: string; path: string; options: { method?: string; body?: unknown } }> = [];
  const result = await installWorkspaceTemplateSkills({
    runtimeUrl: 'http://runtime.test',
    workspaceId: 'ws-academic-research',
    workspaceRoot,
    install: legacyOnlyInstall(async (runtimeUrl, path, options) => {
      calls.push({ runtimeUrl, path, options });
      return { ok: true };
    }),
  });

  assert.equal(result.attempted, 11);
  assert.equal(result.installed, 11);
  assert.deepEqual(result.failures, []);
  assert.equal(calls.length, 11);
  assert.equal(calls[0].runtimeUrl, 'http://runtime.test');
  assert.equal(calls[0].path, '/api/skills/install');
  assert.deepEqual((calls[0].options.body as Record<string, unknown>), {
    source: 'community',
    item_id: 'anthropics/skills/pdf',
    display_name: 'pdf-reader',
    target: 'workspace',
    workspace_id: 'ws-academic-research',
    workspace_root: workspaceRoot,
  });
  assert.deepEqual((calls[1].options.body as Record<string, unknown>), {
    source: 'community',
    item_id: 'Orchestra-Research/AI-Research-SKILLs/0-autoresearch-skill',
    display_name: 'autoresearch',
    target: 'workspace',
    workspace_id: 'ws-academic-research',
    workspace_root: workspaceRoot,
  });
  assert.deepEqual((calls[2].options.body as Record<string, unknown>), {
    source: 'community',
    item_id: 'Orchestra-Research/AI-Research-SKILLs/21-research-ideation/brainstorming-research-ideas',
    display_name: 'brainstorming-research-ideas',
    target: 'workspace',
    workspace_id: 'ws-academic-research',
    workspace_root: workspaceRoot,
  });
  assert.deepEqual((calls[7].options.body as Record<string, unknown>), {
    source: 'community',
    item_id: 'Orchestra-Research/AI-Research-SKILLs/20-ml-paper-writing/academic-plotting',
    display_name: 'academic-plotting',
    target: 'workspace',
    workspace_id: 'ws-academic-research',
    workspace_root: workspaceRoot,
  });
  assert.deepEqual((calls[8].options.body as Record<string, unknown>), {
    source: 'community',
    item_id: 'Orchestra-Research/AI-Research-SKILLs/20-ml-paper-writing/ml-paper-writing',
    display_name: 'ml-paper-writing',
    target: 'workspace',
    workspace_id: 'ws-academic-research',
    workspace_root: workspaceRoot,
  });
  assert.deepEqual((calls[10].options.body as Record<string, unknown>), {
    source: 'community',
    item_id: 'Orchestra-Research/AI-Research-SKILLs/20-ml-paper-writing/systems-paper-writing',
    display_name: 'systems-paper-writing',
    target: 'workspace',
    workspace_id: 'ws-academic-research',
    workspace_root: workspaceRoot,
  });
});

test('presentation template installs pptx and pdf support skills', needsCatalog, async () => {
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'cairnly-template-presentation-skills-'));
  await writeMarketplaceSkillsManifest(workspaceRoot, 'Presentation');

  const calls: Array<{ runtimeUrl: string; path: string; options: { method?: string; body?: unknown } }> = [];
  const result = await installWorkspaceTemplateSkills({
    runtimeUrl: 'http://runtime.test',
    workspaceId: 'ws-presentation',
    workspaceRoot,
    install: legacyOnlyInstall(async (runtimeUrl, path, options) => {
      calls.push({ runtimeUrl, path, options });
      return { ok: true };
    }),
  });

  assert.equal(result.attempted, 2);
  assert.equal(result.installed, 2);
  assert.deepEqual(result.failures, []);
  assert.equal(calls.length, 2);
  assert.deepEqual((calls[0].options.body as Record<string, unknown>), {
    source: 'community',
    item_id: 'anthropics/skills/pptx',
    display_name: 'powerpoint',
    target: 'workspace',
    workspace_id: 'ws-presentation',
    workspace_root: workspaceRoot,
  });
  assert.deepEqual((calls[1].options.body as Record<string, unknown>), {
    source: 'community',
    item_id: 'anthropics/skills/pdf',
    display_name: 'pdf-reader',
    target: 'workspace',
    workspace_id: 'ws-presentation',
    workspace_root: workspaceRoot,
  });
});

test('workspace template skills manifest installs writing skills', needsCatalog, async () => {
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'cairnly-template-writing-skills-'));
  await writeMarketplaceSkillsManifest(workspaceRoot, 'Writing');

  const calls: Array<{ runtimeUrl: string; path: string; options: { method?: string; body?: unknown } }> = [];
  const result = await installWorkspaceTemplateSkills({
    runtimeUrl: 'http://runtime.test',
    workspaceId: 'ws-writing',
    workspaceRoot,
    install: legacyOnlyInstall(async (runtimeUrl, path, options) => {
      calls.push({ runtimeUrl, path, options });
      return { ok: true };
    }),
  });

  assert.equal(result.attempted, 3);
  assert.equal(result.installed, 3);
  assert.deepEqual(result.failures, []);
  assert.deepEqual((calls[0].options.body as Record<string, unknown>), {
    source: 'community',
    item_id: 'anthropics/skills/doc-coauthoring',
    display_name: 'doc-co-authoring',
    target: 'workspace',
    workspace_id: 'ws-writing',
    workspace_root: workspaceRoot,
  });
  assert.deepEqual((calls[1].options.body as Record<string, unknown>), {
    source: 'community',
    item_id: 'anthropics/skills/docx',
    display_name: 'word-documents',
    target: 'workspace',
    workspace_id: 'ws-writing',
    workspace_root: workspaceRoot,
  });
  assert.deepEqual((calls[2].options.body as Record<string, unknown>), {
    source: 'community',
    item_id: 'anthropics/skills/pdf',
    display_name: 'pdf-reader',
    target: 'workspace',
    workspace_id: 'ws-writing',
    workspace_root: workspaceRoot,
  });
});

test('data analysis template installs analysis skills', needsCatalog, async () => {
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'cairnly-template-data-analysis-skills-'));
  await writeMarketplaceSkillsManifest(workspaceRoot, 'DataAnalysis');

  const calls: Array<{ runtimeUrl: string; path: string; options: { method?: string; body?: unknown } }> = [];
  const result = await installWorkspaceTemplateSkills({
    runtimeUrl: 'http://runtime.test',
    workspaceId: 'ws-data-analysis',
    workspaceRoot,
    install: legacyOnlyInstall(async (runtimeUrl, path, options) => {
      calls.push({ runtimeUrl, path, options });
      return { ok: true };
    }),
  });

  assert.equal(result.attempted, 3);
  assert.equal(result.installed, 3);
  assert.deepEqual(result.failures, []);
  assert.deepEqual((calls[0].options.body as Record<string, unknown>), {
    source: 'community',
    item_id: 'anthropics/skills/xlsx',
    display_name: 'spreadsheets',
    target: 'workspace',
    workspace_id: 'ws-data-analysis',
    workspace_root: workspaceRoot,
  });
  assert.deepEqual((calls[1].options.body as Record<string, unknown>), {
    source: 'community',
    item_id: 'anthropics/knowledge-work-plugins/data/skills/statistical-analysis',
    display_name: 'statistical-analysis',
    target: 'workspace',
    workspace_id: 'ws-data-analysis',
    workspace_root: workspaceRoot,
  });
  assert.deepEqual((calls[2].options.body as Record<string, unknown>), {
    source: 'community',
    item_id: 'k-dense-ai/scientific-agent-skills/skills/scientific-visualization',
    display_name: 'scientific-visualization',
    target: 'workspace',
    workspace_id: 'ws-data-analysis',
    workspace_root: workspaceRoot,
  });
});

test('workspace template skills manifest accepts skills.sh-style github skill refs', () => {
  const manifest = parseWorkspaceTemplateSkillsManifest(JSON.stringify({
    skills: [
      {
        skillId: 'research-helper',
        name: 'Research Helper',
        source: 'owner/repo',
      },
    ],
  }));

  assert.deepEqual(manifest.skills, [
    {
      runtimeSource: 'community',
      item_id: 'owner/repo/research-helper',
      display_name: 'Research Helper',
    },
  ]);
});

test('workspace template skills manifest accepts github source urls', () => {
  const manifest = parseWorkspaceTemplateSkillsManifest(JSON.stringify({
    skills: [
      {
        skillId: 'note-taking',
        name: 'Note Taking',
        source: 'https://github.com/example/agent-skills',
      },
      {
        name: 'Deep Research',
        source: 'https://github.com/owner/repo/tree/main/skills/deep-research',
      },
      {
        name: 'Root Skill',
        source: 'https://github.com/owner/root-skill/blob/main/SKILL.md',
      },
    ],
  }));

  assert.deepEqual(manifest.skills, [
    {
      runtimeSource: 'community',
      item_id: 'example/agent-skills/note-taking',
      display_name: 'Note Taking',
    },
    {
      runtimeSource: 'community',
      item_id: 'owner/repo/skills/deep-research',
      display_name: 'Deep Research',
    },
    {
      runtimeSource: 'community',
      item_id: 'owner/root-skill/root-skill',
      display_name: 'Root Skill',
    },
  ]);
});

test('workspace template skills manifest keeps explicit install entries as an escape hatch', () => {
  const manifest = parseWorkspaceTemplateSkillsManifest(JSON.stringify({
    skills: [
      {
        catalog: 'aif',
        itemId: 'skill/code-review',
        displayName: 'code-review',
      },
    ],
  }));

  assert.deepEqual(manifest.skills, [
    {
      runtimeSource: 'aif',
      item_id: 'skill/code-review',
      display_name: 'code-review',
    },
  ]);
});


test('reviewed template skills install by skill_id, and unavailable ones are reported by name', needsCatalog, async () => {
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'cairnly-template-reviewed-skills-'));
  await writeMarketplaceSkillsManifest(workspaceRoot, 'Web');

  const bodies: Array<Record<string, unknown>> = [];
  const result = await installWorkspaceTemplateSkills({
    runtimeUrl: 'http://runtime.test',
    workspaceId: 'ws-web',
    workspaceRoot,
    install: async (_runtimeUrl, _path, options) => {
      const body = options.body as Record<string, unknown>;
      bodies.push(body);
      if (body.skill_id === 'shadcn-ui-ui/shadcn') return { ok: true };
      // Everything else isn't approved and the legacy path is closed (gate flipped).
      throw Object.assign(new Error('Update Cairnly'), { code: body.skill_id ? 'skill_not_available' : 'client_upgrade_required' });
    },
  });

  assert.equal(result.attempted, 4);
  assert.equal(result.installed, 1);
  // Not approved, then the legacy path asks for a newer client: that reads as
  // "update Cairnly", not "not available".
  assert.deepEqual(result.unavailable, []);
  assert.deepEqual(result.upgradeRequired.sort(), ['Frontend Design', 'React Best Practices', 'Web Design Guidelines']);
  assert.ok(bodies.some((body) => body.skill_id === 'shadcn-ui-ui/shadcn' && !('source' in body)));
});

test('template skills report not-available and update-Cairnly separately, with a long install timeout', needsCatalog, async () => {
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'cairnly-template-upgrade-required-'));
  await writeMarketplaceSkillsManifest(workspaceRoot, 'Web');

  const timeouts: Array<number | undefined> = [];
  const result = await installWorkspaceTemplateSkills({
    runtimeUrl: 'http://runtime.test',
    workspaceId: 'ws-web',
    workspaceRoot,
    install: async (_runtimeUrl, _path, options) => {
      timeouts.push(options?.timeout);
      const body = options?.body as Record<string, unknown>;
      if (body.skill_id === 'shadcn-ui-ui/shadcn') {
        throw Object.assign(new Error('Update Cairnly to install skills.'), { code: 'client_upgrade_required' });
      }
      throw Object.assign(new Error('not available'), { code: 'skill_not_available' });
    },
  });

  assert.equal(result.installed, 0);
  assert.equal(result.upgradeRequired.length, 1);
  assert.equal(result.unavailable.length, 3);
  assert.ok(timeouts.length > 0 && timeouts.every((timeout) => timeout === SKILL_INSTALL_TIMEOUT_MS));
  assert.ok(SKILL_INSTALL_TIMEOUT_MS > 30_000);
});

test('reviewed install errors other than not-available are not masked by the legacy fallback', needsCatalog, async () => {
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'cairnly-template-reviewed-error-'));
  await writeMarketplaceSkillsManifest(workspaceRoot, 'Writing');

  let legacyCalls = 0;
  const result = await installWorkspaceTemplateSkills({
    runtimeUrl: 'http://runtime.test',
    workspaceId: 'ws-writing',
    workspaceRoot,
    install: async (_runtimeUrl, _path, options) => {
      if (!(options.body as Record<string, unknown>).skill_id) legacyCalls += 1;
      throw Object.assign(new Error("didn't match the approved version"), { code: 'content_mismatch' });
    },
  });

  assert.equal(legacyCalls, 0);
  assert.equal(result.failures.length, 3);
  assert.deepEqual(result.unavailable, []);
});

test('starter packs tell the user to update Cairnly for skills that need a newer client', async () => {
  for (const locale of ['en', 'zh-CN']) {
    const strings = JSON.parse(await readFile(
      new URL(`../../../packages/localization/renderer/${locale}/workspace.json`, import.meta.url),
      'utf8',
    )) as Record<string, string>;
    assert.match(strings.template_skills_upgrade_required ?? '', /\{\{names\}\}/);
  }
});
