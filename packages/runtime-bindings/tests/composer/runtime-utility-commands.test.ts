import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildRuntimeUtilityCommandSuggestions,
  formatRuntimeMemoryFile,
  formatRuntimeMemoryIndex,
  formatRuntimeMcpCatalog,
  formatRuntimeMcpConfig,
  formatRuntimePlanList,
  formatRuntimePluginCatalog,
  formatRuntimeSkillCatalog,
  formatRuntimeTodos,
  formatRuntimeWorkspaceStatus,
  formatInstalledSkills,
  parseRuntimeUtilityCommand,
  runtimeCatalogSkillItems,
  runRuntimeUtilityCommand,
  resolveRuntimePlanSlug,
} from '../../src/composer/runtime-utility-commands.js';

test('runtime utility suggestions expose shared non-Desktop command discovery', () => {
  assert.deepEqual(
    buildRuntimeUtilityCommandSuggestions('/').map((suggestion) => suggestion.value),
    ['/workspace', '/todos', '/plans', '/plan ', '/skills', '/mcp ', '/memory ', '/catalog ', '/install '],
  );
  assert.deepEqual(
    buildRuntimeUtilityCommandSuggestions('/mcp ').map((suggestion) => suggestion.value),
    ['/mcp workspace', '/mcp global'],
  );
  assert.deepEqual(
    buildRuntimeUtilityCommandSuggestions('/catalog r').map((suggestion) => suggestion.value),
    ['/catalog refresh'],
  );
  assert.deepEqual(
    buildRuntimeUtilityCommandSuggestions('/install ').map((suggestion) => suggestion.value),
    ['/install skill ', '/install mcp '],
  );
});

test('runtime utility slash parser recognizes shared runtime-backed commands', () => {
  assert.deepEqual(parseRuntimeUtilityCommand('/todos'), { kind: 'todos' });
  assert.deepEqual(parseRuntimeUtilityCommand('/workspace'), { kind: 'workspaceStatus' });
  assert.deepEqual(parseRuntimeUtilityCommand('/plans'), { kind: 'plans' });
  assert.deepEqual(parseRuntimeUtilityCommand('/skills'), { kind: 'skills' });
  assert.deepEqual(parseRuntimeUtilityCommand('/mcp'), { kind: 'mcpConfig', scope: 'workspace' });
  assert.deepEqual(parseRuntimeUtilityCommand('/mcp global'), { kind: 'mcpConfig', scope: 'global' });
  assert.deepEqual(parseRuntimeUtilityCommand('/plan plan_a'), { kind: 'planDetail', slug: 'plan_a' });
  assert.deepEqual(parseRuntimeUtilityCommand('/plan accept'), { kind: 'planAccept', slug: null });
  assert.deepEqual(parseRuntimeUtilityCommand('/plan accept plan_a'), { kind: 'planAccept', slug: 'plan_a' });
  assert.deepEqual(parseRuntimeUtilityCommand('/plan feedback plan_a use composition'), {
    kind: 'planFeedback',
    slug: 'plan_a',
    feedback: 'use composition',
  });
  assert.deepEqual(parseRuntimeUtilityCommand('/memory'), { kind: 'memoryIndex' });
  assert.deepEqual(parseRuntimeUtilityCommand('/memory project/overview.md'), {
    kind: 'memoryFile',
    path: 'project/overview.md',
  });
  assert.deepEqual(parseRuntimeUtilityCommand('/catalog'), {
    kind: 'catalog',
    catalogKind: 'skills',
    query: null,
  });
  assert.deepEqual(parseRuntimeUtilityCommand('/catalog plugins docs'), {
    kind: 'catalog',
    catalogKind: 'plugins',
    query: 'docs',
  });
  assert.deepEqual(parseRuntimeUtilityCommand('/catalog refresh'), { kind: 'catalogRefresh' });
  assert.deepEqual(parseRuntimeUtilityCommand('/install skill aif docs/writer global'), {
    kind: 'installSkill',
    source: 'aif',
    itemId: 'docs/writer',
    destination: 'global',
  });
  assert.deepEqual(parseRuntimeUtilityCommand('/install mcp docs'), {
    kind: 'installMcp',
    serverId: 'docs',
    destination: 'workspace',
  });
});

test('runtime utility formatters produce compact text for non-React clients', () => {
  assert.equal(
    formatRuntimeTodos([
      {
        id: 'todo-1',
        content: 'Write tests',
        status: 'in_progress',
        active_form: 'Writing tests',
        depends_on: [],
      },
    ]),
    '[in progress] Write tests',
  );

  assert.equal(
    formatRuntimePlanList([
      { slug: 'plan_a', name: 'Plan A', is_active: true },
      { slug: 'plan_b', name: 'Plan B', is_active: false },
    ]),
    '[active] plan_a - Plan A\n[saved] plan_b - Plan B',
  );

  assert.equal(
    formatRuntimeMemoryIndex({
      default_path: 'project/overview.md',
      files: [
        {
          path: 'project/overview.md',
          name: 'overview',
          kind: 'file',
          type: 'project',
          description: 'Project notes',
        },
      ],
    }),
    'project/overview.md - project - Project notes',
  );

  assert.equal(
    formatRuntimeMemoryFile({
      path: 'project/overview.md',
      markdown: '# Overview',
      metadata: {
        kind: 'entry',
        name: 'Overview',
        description: 'Project notes',
        type: 'project',
      },
    }),
    'Overview\nProject notes\n\n# Overview',
  );

  assert.equal(
    formatRuntimeWorkspaceStatus({
      runtimeUrl: 'http://127.0.0.1:9999',
      workspaceId: 'ws_repo',
      workspaceRoot: '/workspace/repo',
      workspaceLabel: 'repo',
      chatId: 'chat_123',
    }),
    [
      'Active runtime session:',
      '  Workspace: repo',
      '  Workspace path: /workspace/repo',
      '  Workspace ID: ws_repo',
      '  Chat ID: chat_123',
      '  Runtime: http://127.0.0.1:9999',
    ].join('\n'),
  );

  assert.equal(
    formatInstalledSkills([
      {
        name: 'writer',
        description: 'Draft project docs',
        source_path: '/workspace/.cairnly/skills/writer',
        scope: 'workspace',
      },
    ]),
    '[workspace] writer - Draft project docs',
  );

  assert.equal(
    formatRuntimeMcpConfig(
      {
        mcp_servers: {
          docs: {
            command: 'cairnly-docs',
            transport: 'stdio',
          },
        },
        enabled_mcp_servers: [{ server_id: 'search', display_name: 'Search' }],
      },
      'workspace',
    ),
    'workspace MCP config:\n  docs - stdio cairnly-docs\nEnabled runtime MCP servers:\n  Search',
  );

  assert.equal(
    formatRuntimeSkillCatalog([
      {
        source: 'aif',
        item_id: 'docs/writer',
        display_name: 'Doc Writer',
        installable: true,
      },
    ]),
    'aif:docs/writer - Doc Writer (install: /install skill aif docs/writer)',
  );

  assert.equal(
    formatRuntimeMcpCatalog([
      {
        server_id: 'docs',
        display_name: 'Docs',
      },
    ]),
    'docs - Docs (install: /install mcp docs)',
  );

  assert.equal(
    formatRuntimePluginCatalog([
      {
        id: 'plugin-docs',
        display_name: 'Docs Plugin',
        install_supported: false,
      },
    ]),
    'plugin-docs - Docs Plugin',
  );
});

test('runtime utility plan slug resolution defaults to the active plan', () => {
  const plans = [
    { slug: 'plan_a', name: 'Plan A', is_active: false },
    { slug: 'plan_b', name: 'Plan B', is_active: true },
  ];
  assert.equal(resolveRuntimePlanSlug(plans, null), 'plan_b');
  assert.equal(resolveRuntimePlanSlug(plans, 'plan_a'), 'plan_a');
  assert.equal(resolveRuntimePlanSlug([], null), null);
});

test('runtime catalog skill normalization merges AIF, YAML, and community sources', () => {
  assert.deepEqual(
    runtimeCatalogSkillItems({
      aifSkills: [{ id: 'aif/docs', display_name: 'AIF Docs' }],
      storeSkills: [{ skill_id: 'yaml-docs', display_name: 'YAML Docs', vercel_repo: 'cairnly/skills@yaml-docs' }],
      communitySkills: [{ id: 'github.com/acme/docs', slug: 'docs', name: 'Community Docs', source: 'acme' }],
    }).map((item) => ({
      source: item.source,
      item_id: item.item_id,
      display_name: item.display_name,
      installable: item.installable,
    })),
    [
      { source: 'aif', item_id: 'aif/docs', display_name: 'AIF Docs', installable: true },
      { source: 'community', item_id: 'github.com/acme/docs', display_name: 'Community Docs', installable: true },
      { source: 'yaml', item_id: 'cairnly/skills@yaml-docs', display_name: 'YAML Docs', installable: true },
    ],
  );
});

test('runtime catalog leaves uploaded skills out and searches word by word', () => {
  const items = runtimeCatalogSkillItems({
    storeSkills: [
      { skill_id: 'uploads/skill-submit', display_name: 'skill-submit', install_source: 'upload', item_id: 'uploads/skill-submit' },
      { skill_id: 'submit-skill', display_name: 'skill-submit', vercel_repo: 'cairnly/skills@skill-submit' },
      { skill_id: 'yaml-docs', display_name: 'YAML Docs', vercel_repo: 'cairnly/skills@yaml-docs' },
    ],
    query: 'submit-skill',
  });
  assert.deepEqual(
    items.map((item) => ({ source: item.source, item_id: item.item_id, installable: item.installable })),
    [{ source: 'yaml', item_id: 'cairnly/skills@skill-submit', installable: true }],
  );
});

test('runtime utility executor returns formatted messages and continuations', async () => {
  const workspace = await runRuntimeUtilityCommand({
    runtimeUrl: 'http://runtime',
    workspaceId: 'ws-1',
    chatId: 'chat-1',
    workspaceRoot: '/workspace',
    workspaceLabel: 'workspace',
    command: { kind: 'workspaceStatus' },
  });
  assert.equal(
    workspace.message,
    [
      'Active runtime session:',
      '  Workspace: workspace',
      '  Workspace path: /workspace',
      '  Workspace ID: ws-1',
      '  Chat ID: chat-1',
      '  Runtime: http://runtime',
    ].join('\n'),
  );

  const todos = await runRuntimeUtilityCommand(
    {
      runtimeUrl: 'http://runtime',
      workspaceId: 'ws-1',
      chatId: 'chat-1',
      command: { kind: 'todos' },
    },
    {
      fetchChatTodos: async () => [
        {
          id: 'todo-1',
          content: 'Share command contract',
          status: 'pending',
          active_form: 'Sharing command contract',
          depends_on: [],
        },
      ],
    },
  );
  assert.equal(todos.message, '[pending] Share command contract');

  const accepted = await runRuntimeUtilityCommand(
    {
      runtimeUrl: 'http://runtime',
      workspaceId: 'ws-1',
      chatId: 'chat-1',
      command: { kind: 'planAccept', slug: null },
    },
    {
      listChatPlans: async () => [{ slug: 'plan_a', name: 'Plan A', is_active: true }],
      acceptChatPlan: async () => ({
        next_prompt: 'continue plan',
        harness_mode: '',
        plan_slug: 'plan_a',
      }),
    },
  );
  assert.deepEqual(accepted, {
    message: 'Accepted plan plan_a.',
    continuation: {
      prompt: 'continue plan',
      harnessMode: 'edit',
    },
  });

  const skills = await runRuntimeUtilityCommand(
    {
      runtimeUrl: 'http://runtime',
      workspaceId: 'ws-1',
      chatId: 'chat-1',
      command: { kind: 'skills' },
    },
    {
      fetchInstalledSkills: async () => [
        {
          name: 'writer',
          description: 'Draft project docs',
          source_path: null,
          scope: 'workspace',
        },
      ],
    },
  );
  assert.equal(skills.message, '[workspace] writer - Draft project docs');

  const mcp = await runRuntimeUtilityCommand(
    {
      runtimeUrl: 'http://runtime',
      workspaceId: 'ws-1',
      chatId: 'chat-1',
      workspaceRoot: '/workspace',
      command: { kind: 'mcpConfig', scope: 'workspace' },
    },
    {
      fetchWorkspaceMcpConfig: async (_runtimeUrl, workspaceRoot) => ({
        mcp_servers: {
          docs: { url: `file://${workspaceRoot}/docs` },
        },
      }),
    },
  );
  assert.equal(mcp.message, 'workspace MCP config:\n  docs - file:///workspace/docs');
});

test('runtime utility executor installs catalog items with workspace scope', async () => {
  const calls: unknown[] = [];
  const result = await runRuntimeUtilityCommand(
    {
      runtimeUrl: 'http://runtime',
      workspaceId: 'ws-1',
      chatId: 'chat-1',
      workspaceRoot: '/workspace',
      command: {
        kind: 'installSkill',
        source: 'aif',
        itemId: 'docs/writer',
        destination: 'workspace',
      },
    },
    {
      installRuntimeCatalogSkill: async (input) => {
        calls.push(input);
      },
    },
  );

  assert.equal(result.message, 'Installed skill docs/writer to workspace.');
  assert.deepEqual(calls, [
    {
      runtimeUrl: 'http://runtime',
      source: 'aif',
      itemId: 'docs/writer',
      destination: 'workspace',
      workspaceId: 'ws-1',
      workspaceRoot: '/workspace',
    },
  ]);
});
