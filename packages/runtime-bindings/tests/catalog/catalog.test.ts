import test from 'node:test';
import assert from 'node:assert/strict';

import {
  catalogItemToRuntimeInstallInput,
  catalogSkillFolderName,
  filterCatalog,
  installedMcpItems,
  matchesSearchQuery,
  normalizeAifSkill,
  normalizeMcpServer,
  normalizeStoreSkill,
  searchNameRank,
  searchTokens,
  withoutUploadedSkills,
} from '../../src/catalog/catalog.js';

test('normalizes catalog skills and install inputs with shared folder naming', () => {
  const skill = normalizeAifSkill({
    id: 'owner/repo/path/to/my-skill',
    display_name: 'My Skill',
    description: 'Does a thing',
  });

  assert.equal(skill.item_id, 'owner/repo/path/to/my-skill');
  assert.equal(catalogSkillFolderName(skill), 'my-skill');
  assert.deepEqual(
    catalogItemToRuntimeInstallInput({
      target: { kind: 'skill', item: skill },
      destination: 'workspace',
    }),
    {
      kind: 'skill',
      destination: 'workspace',
      request: {
        source: 'aif',
        item_id: 'owner/repo/path/to/my-skill',
        display_name: 'my-skill',
      },
    },
  );
});

test('preserves admin-published skill source and item id for runtime installation', () => {
  const aif = normalizeStoreSkill({
    skill_id: 'team-code-review',
    display_name: 'Team Code Review',
    install_source: 'aif',
    item_id: 'skills/team-code-review',
    store_type: 'in_house',
  });
  const community = normalizeStoreSkill({
    skill_id: 'community-review',
    display_name: 'Community Review',
    install_source: 'community',
    item_id: 'owner/repository/community-review',
    store_type: 'community',
  });

  assert.equal(aif.source, 'aif');
  assert.equal(aif.item_id, 'skills/team-code-review');
  assert.equal(aif.installable, true);
  assert.deepEqual(
    catalogItemToRuntimeInstallInput({
      target: { kind: 'skill', item: aif },
      destination: 'global',
    }),
    {
      kind: 'skill',
      destination: 'global',
      request: {
        source: 'aif',
        item_id: 'skills/team-code-review',
        display_name: 'team-code-review',
      },
    },
  );
  assert.equal(community.source, 'community');
  assert.equal(community.item_id, 'owner/repository/community-review');
  assert.equal(community.is_official, false);
  assert.equal(community.installable, true);
});

test('normalizes opaque MCP labels to readable catalog display names', () => {
  const server = normalizeMcpServer({
    server_id: 'docs',
    name: '8e7f6a5b4c3d2e1f',
    description: 'Docs browser',
    command: 'npx',
  });

  assert.equal(server.id, 'docs');
  assert.equal(server.display_name, 'Docs browser');
  assert.deepEqual(
    catalogItemToRuntimeInstallInput({
      target: { kind: 'mcp-server', item: server },
      destination: 'global',
    }),
    {
      kind: 'mcp-server',
      destination: 'global',
      request: {
        alias: 'docs',
        entry: {
          command: 'npx',
          args: [],
          env: {},
          url: undefined,
        },
      },
    },
  );
});

test('filters shared catalog snapshots by kind and installed state', () => {
  const installed = installedMcpItems(['global-docs'], ['workspace-db']);
  const filtered = filterCatalog({
    kindFilter: 'mcp',
    statusFilter: 'installed',
    query: 'workspace',
    selectedCategories: new Set(),
    skills: [],
    mcpServers: [],
    plugins: [],
    installed,
  });

  assert.deepEqual(filtered.installed, [
    {
      kind: 'installed-mcp',
      id: 'mcp:workspace:workspace-db',
      display_name: 'workspace-db',
      scope: 'workspace',
    },
  ]);
});

test('Store search splits words on separators and matches them in any order', () => {
  assert.deepEqual(searchTokens(' Skill-Submit_v2/x.y '), ['skill', 'submit', 'v2', 'x', 'y']);
  assert.equal(matchesSearchQuery('submit-skill', ['skill-submit']), true);
  assert.equal(matchesSearchQuery('subm sk', [null, 'skill-submit']), true);
  assert.equal(matchesSearchQuery('pdf forms', ['PDF tools', 'Fill and read forms']), true);
  assert.equal(matchesSearchQuery('submit-pdf', ['skill-submit']), false);
  assert.equal(matchesSearchQuery('  ', []), true);
  assert.equal(searchNameRank('skill submit', ['skill-submit']), 0);
  assert.equal(searchNameRank('submit-skill', ['skill-submit']), 1);
  assert.equal(searchNameRank('submit', ['reviewer']), 2);
});

test('clients that install by source and item_id leave uploaded skills out', () => {
  const upload = normalizeStoreSkill({
    skill_id: 'uploads/skill-submit',
    display_name: 'skill-submit',
    install_source: 'upload',
    item_id: 'uploads/skill-submit',
  });
  assert.equal(upload.source, 'upload');
  assert.equal(upload.installable, false);
  const rows = [
    { skill_id: 'uploads/skill-submit', display_name: 'skill-submit', install_source: 'upload' as const },
    { skill_id: 'aif/docs', display_name: 'Docs', install_source: 'aif' as const },
    { skill_id: 'yaml-docs', display_name: 'YAML Docs' },
  ];
  assert.deepEqual(withoutUploadedSkills(rows).map((row) => row.skill_id), ['aif/docs', 'yaml-docs']);
});
