import test from 'node:test';
import assert from 'node:assert/strict';

import { createEmptySidebarState } from '../shared/protocol.js';
import {
  buildComposerUiModel,
  buildContextIndicatorModel,
  buildPromptHistory,
  buildSlashCommandUiSuggestions,
  buildWorkspaceSessionChipModel,
  findTrailingSlashCommandTrigger,
} from '../webview-ui/src/composer.js';

test('buildComposerUiModel mirrors the web composer selection model', () => {
  const view = {
    ...createEmptySidebarState(),
    chat: {
      chat_id: 'chat_1',
      title: 'Builder chat',
      status: 'active',
      is_pinned: false,
      metadata: {},
      extra: {},
      model: 'builder',
      composer_preferences: {
        mode: 'builder',
        llm_id: null,
        extra_tool_server_ids: ['docs'],
      },
      scope: {
        kind: 'workspace' as const,
        workspace_root: '/repo',
      },
      tool_count: 0,
      local_tools: [{ alias: 'fs_read', name: 'workspace.read_file', description: 'Read files' }],
      warnings: [],
      cwd: '/repo',
      mcp_config_path: null,
    },
    resolved: {
      composer_preferences: {
        mode: 'builder',
        llm_id: null,
        extra_tool_server_ids: ['docs'],
      },
      default_llm_id: 'gpt-main',
      default_llm: {
        llm_id: 'gpt-main',
        display_name: 'GPT Main',
      },
      selected_llm_id: null,
      selected_llm: null,
      extra_tool_servers: [{ server_id: 'docs', display_name: 'Docs' }],
      effective_model_name: 'gpt-main',
      request_params: {},
    },
    models: [{ id: 'builder', name: 'Builder model' }],
    installedSkills: [
      {
        name: 'writer',
        description: 'Draft docs',
        source_path: '/repo/.cairnly/skills/writer',
        scope: 'workspace' as const,
      },
    ],
    mcpServers: [
      { server_id: 'repo', display_name: 'Repo' },
      { server_id: 'docs', display_name: 'Docs' },
      { server_id: 'artifact', display_name: 'Artifacts', server_type: 'artifact' },
    ],
  };

  const ui = buildComposerUiModel(view);

  assert.equal(ui.selectedServiceLabel, 'Builder model');
  assert.equal(ui.selectedLlmLabel, 'Default (GPT Main)');
  assert.equal(ui.toolsSummaryLabel, '1 extra · 1 workspace · 1 skill');
  assert.equal(ui.installedSkillCount, 1);
  assert.equal(ui.showContextChips, true);
  // Agent-bound "built-in" tools were removed with the agent catalog.
  assert.deepEqual(ui.builtInToolServers, []);
  assert.deepEqual(
    ui.extraToolOptions.map((server) => server.server_id),
    ['repo', 'docs'],
  );
  assert.deepEqual(ui.selectedExtraToolChips, [{ id: 'docs', label: 'Docs' }]);
  assert.deepEqual(ui.workspaceLocalTools.map((tool) => tool.alias), ['fs_read']);
});

test('buildComposerUiModel renders default runtime mode with Desktop label', () => {
  const ui = buildComposerUiModel({
    ...createEmptySidebarState(),
    chat: {
      chat_id: 'chat_1',
      title: 'Default chat',
      status: 'active',
      is_pinned: false,
      metadata: {},
      extra: {},
      model: null,
      composer_preferences: {
        mode: null,
        llm_id: null,
        extra_tool_server_ids: [],
        disabled_mcp_server_ids: [],
      },
      tool_count: 0,
      local_tools: [],
      warnings: [],
    },
  });

  assert.equal(ui.selectedServiceLabel, 'Ask Permission');
});

test('buildContextIndicatorModel mirrors Desktop context-window details', () => {
  const view = {
    ...createEmptySidebarState(),
    chat: {
      chat_id: 'chat_1',
      title: 'Builder chat',
      status: 'active',
      is_pinned: false,
      metadata: {},
      extra: {},
      model: 'builder',
      composer_preferences: {
        mode: 'builder',
        llm_id: 'gpt-main',
        extra_tool_server_ids: [],
      },
      tool_count: 0,
      local_tools: [],
      warnings: [],
      cumulative_usage: {
        input_tokens: 100_000,
        output_tokens: 23_456,
        total_tokens: 123_456,
      },
      context_tokens_estimate: 72_000,
    },
    chatUsage: {
      input_tokens: 101_000,
      output_tokens: 24_000,
      total_tokens: 125_000,
      context_tokens: 86_000,
      context_window: 120_000,
      will_compact: true,
    },
    resolved: {
      composer_preferences: {
        mode: 'builder',
        llm_id: 'gpt-main',
        extra_tool_server_ids: [],
      },
      default_llm_id: 'default-large',
      default_llm: {
        llm_id: 'default-large',
        display_name: 'Default Large',
        context_length: 200_000,
      },
      selected_llm_id: 'gpt-main',
      selected_llm: null,
      extra_tool_servers: [],
      effective_model_name: 'gpt-main',
      request_params: {},
    },
    llms: [
      {
        llm_id: 'gpt-main',
        display_name: 'GPT Main',
        context_length: 100_000,
      },
    ],
  };

  const model = buildContextIndicatorModel(view);

  assert.equal(model?.shortLabel, '86k / 120k');
  assert.equal(model?.exactLabel, '125,000 total tokens consumed');
  assert.equal(model?.contextLabel, 'Active context: 86,000 / 120,000 tokens');
  assert.equal(model?.percentLabel, '72% of context window used');
  assert.equal(model?.tone, 'warning');
  assert.equal(model?.willCompact, true);
});

test('buildWorkspaceSessionChipModel exposes active workspace session details', () => {
  const view = {
    ...createEmptySidebarState(),
    workspaceLabel: 'repo',
    workspacePath: '/Users/me/repo',
    activeWorkspaceId: 'ws_repo',
    activeChatId: 'chat_123',
    runtimeUrl: 'http://127.0.0.1:12345',
    runtimeStatus: 'ready' as const,
    chat: {
      chat_id: 'chat_123',
      title: 'Builder chat',
      status: 'active',
      is_pinned: false,
      metadata: {},
      extra: {},
      model: null,
      composer_preferences: {
        mode: null,
        llm_id: null,
        extra_tool_server_ids: [],
      },
      tool_count: 0,
      local_tools: [],
      warnings: [],
    },
  };

  assert.deepEqual(buildWorkspaceSessionChipModel(view), {
    label: 'repo',
    title: [
      'Workspace: repo',
      'Path: /Users/me/repo',
      'Workspace ID: ws_repo',
      'Chat ID: chat_123',
      'Runtime: http://127.0.0.1:12345',
    ].join('\n'),
    command: '/workspace',
  });
});

test('buildWorkspaceSessionChipModel falls back to path basename before runtime is ready', () => {
  const view = {
    ...createEmptySidebarState(),
    workspacePath: '/Users/me/repo',
    runtimeStatus: 'starting' as const,
  };

  assert.deepEqual(buildWorkspaceSessionChipModel(view), {
    label: 'repo',
    title: 'Workspace: repo\nPath: /Users/me/repo',
    command: null,
  });
});

test('buildPromptHistory mirrors Desktop composer prompt recall inputs', () => {
  const messages = [
    { id: 'u1', role: 'user', content: 'first prompt', contentParts: [] },
    { id: 'a1', role: 'assistant', content: 'response', contentParts: [] },
    { id: 'u2', role: 'user', content: 'first prompt', contentParts: [] },
    { id: 'u3', role: 'user', content: 'second prompt', contentParts: [] },
    { id: 'u4', role: 'user', content: '', contentParts: [] },
  ];

  assert.deepEqual(buildPromptHistory(messages as never), [
    'first prompt',
    'second prompt',
  ]);
  assert.deepEqual(buildPromptHistory(messages as never, 1), ['second prompt']);
});

test('buildSlashCommandUiSuggestions mirrors Desktop built-in mode commands', () => {
  assert.deepEqual(
    buildSlashCommandUiSuggestions('/').map((suggestion) => suggestion.value),
    ['/edit', '/plan', '/bypass-permission'],
  );
  assert.deepEqual(
    buildSlashCommandUiSuggestions('/p').map((suggestion) => suggestion.value),
    ['/plan', '/bypass-permission', '/edit'],
  );
  assert.deepEqual(buildSlashCommandUiSuggestions('hello'), []);
  assert.deepEqual(buildSlashCommandUiSuggestions('/plan\nsecond line'), []);
  assert.deepEqual(findTrailingSlashCommandTrigger('switch to /pl'), {
    start: 'switch to '.length,
    query: 'pl',
    replaceableString: '/pl',
  });
});

test('buildSlashCommandUiSuggestions exposes installed runtime skills in the webview composer', () => {
  const skills = [
    {
      name: 'writer',
      description: 'Draft project docs',
      source_path: '/repo/.cairnly/skills/writer',
      scope: 'workspace' as const,
    },
  ];

  assert.deepEqual(
    buildSlashCommandUiSuggestions('/w', skills).map((suggestion) => suggestion.value),
    ['/plan', '/writer '],
  );
  assert.deepEqual(
    buildSlashCommandUiSuggestions('/', skills).map((suggestion) => suggestion.label),
    ['/edit', '/plan', '/bypass-permission', 'writer'],
  );
});
