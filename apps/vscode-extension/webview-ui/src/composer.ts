import { buildToolInventory } from 'cairnly-runtime-bindings/tools';
import {
  buildRuntimeSkillSlashSuggestions,
  type RuntimeSkillSlashSuggestion,
} from 'cairnly-runtime-bindings/composer-suggestions';
import {
  buildChatContextIndicatorModel,
  type ContextIndicatorModel,
} from 'cairnly-runtime-bindings/context-indicator';
import {
  buildWorkspaceSessionIdentityModel,
  type WorkspaceSessionIdentityModel,
} from 'cairnly-runtime-bindings/workspace-session';
import {
  DEFAULT_RUNTIME_MODE_ID,
  DEFAULT_RUNTIME_MODE_LABEL,
  RUNTIME_MODE_LABELS,
  labelForRuntimeMode,
} from 'cairnly-runtime-bindings/composer-modes';
import { sanitizeRuntimeDisplayText } from 'cairnly-runtime-bindings/transcript';
import type { SkillInfo } from 'cairnly-runtime-bindings';
import type { StructuredMessage } from 'cairnly-runtime-bindings/structured';

import type { SidebarViewState } from '../../shared/protocol';

export type ComposerChip = {
  id: string;
  label: string;
};

export type ComposerUiModel = {
  builtInToolServers: Array<{ server_id: string; display_name?: string | null }>;
  extraToolOptions: Array<{
    server_id: string;
    display_name?: string | null;
    server_type?: string | null;
    runtime_managed?: boolean;
    enabled_by_default?: boolean;
    source?: string | null;
    enabled?: boolean;
  }>;
  selectedExtraToolChips: ComposerChip[];
  workspaceLocalTools: Array<{ alias: string; name: string; description?: string | null }>;
  installedSkillCount: number;
  selectedServiceLabel: string;
  selectedLlmLabel: string;
  toolsSummaryLabel: string;
  showContextChips: boolean;
};

export type WorkspaceSessionChipModel = WorkspaceSessionIdentityModel;

export type DesktopSlashCommandSuggestion = {
  label: string;
  value: string;
  description: string;
  kind: 'command';
  mode: 'edit' | 'plan' | 'dangerous-edit';
};

export type SlashCommandUiSuggestion = DesktopSlashCommandSuggestion | RuntimeSkillSlashSuggestion;

export type { ContextIndicatorModel };

export const DEFAULT_MODE_ID = DEFAULT_RUNTIME_MODE_ID;
export const DEFAULT_MODE_LABEL = DEFAULT_RUNTIME_MODE_LABEL;

export const DESKTOP_MODE_LABELS: Record<string, string> = { ...RUNTIME_MODE_LABELS };

export const DESKTOP_SLASH_COMMANDS: readonly DesktopSlashCommandSuggestion[] = [
  {
    label: '/edit',
    value: '/edit',
    description: 'Ask permission for edits',
    kind: 'command',
    mode: 'edit',
  },
  {
    label: '/plan',
    value: '/plan',
    description: 'Switch to plan mode',
    kind: 'command',
    mode: 'plan',
  },
  {
    label: '/bypass-permission',
    value: '/bypass-permission',
    description: 'Bypass permission for edits',
    kind: 'command',
    mode: 'dangerous-edit',
  },
];

export type SlashCommandTrigger = {
  start: number;
  query: string;
  replaceableString: string;
};

export function findTrailingSlashCommandTrigger(input: string): SlashCommandTrigger | null {
  if (input.includes('\n')) return null;
  const match = /(^|\s)\/([a-z0-9-]*)$/.exec(input);
  if (!match) return null;
  const leading = match[1] ?? '';
  const query = match[2] ?? '';
  const start = match.index + leading.length;
  return {
    start,
    query,
    replaceableString: `/${query}`,
  };
}

function labelForServer(
  server: { server_id: string; display_name?: string | null } | undefined,
  fallbackId: string,
): string {
  return server?.display_name || server?.server_id || fallbackId;
}

export function buildComposerUiModel(view: SidebarViewState): ComposerUiModel {
  const chat = view.chat;
  const resolved = view.resolved;
  const toolInventory = buildToolInventory(chat, resolved, view.mcpServers);
  const metadataById = new Map(view.mcpServers.map((server) => [server.server_id, server]));
  const builtInToolServers = toolInventory.builtInToolServers;
  const extraToolOptions = toolInventory.extraToolOptions;

  const selectedExtraIds = chat?.composer_preferences.extra_tool_server_ids ?? [];
  const selectedExtraToolChips = selectedExtraIds.map((serverId) => ({
    id: serverId,
    label: labelForServer(metadataById.get(serverId), serverId),
  }));

  const selectedMode = chat?.composer_preferences.mode ?? null;
  const selectedModeFallbackLabel = selectedMode
    ? sanitizeRuntimeDisplayText(
        view.models.find((model) => model.id === selectedMode)?.name ||
        selectedMode,
      )
    : null;
  const selectedServiceLabel = labelForRuntimeMode(selectedMode, selectedModeFallbackLabel);

  const selectedLlmLabel = chat?.composer_preferences.llm_id
    ? resolved?.selected_llm?.display_name ||
      resolved?.selected_llm?.model_name ||
      resolved?.selected_llm?.llm_id ||
      chat.composer_preferences.llm_id
    : resolved?.default_llm?.display_name || resolved?.default_llm?.model_name || resolved?.default_llm?.llm_id
      ? `Default (${resolved?.default_llm?.display_name || resolved?.default_llm?.model_name || resolved?.default_llm?.llm_id})`
      : 'Default';

  return {
    builtInToolServers,
    extraToolOptions,
    selectedExtraToolChips,
    workspaceLocalTools: toolInventory.workspaceLocalTools,
    installedSkillCount: view.installedSkills.length,
    selectedServiceLabel,
    selectedLlmLabel,
    toolsSummaryLabel: [
      builtInToolServers.length > 0 ? `${builtInToolServers.length} built-in` : null,
      selectedExtraToolChips.length > 0 ? `${selectedExtraToolChips.length} extra` : null,
      toolInventory.workspaceLocalTools.length > 0 ? `${toolInventory.workspaceLocalTools.length} workspace` : null,
      view.installedSkills.length > 0 ? `${view.installedSkills.length} skill${view.installedSkills.length === 1 ? '' : 's'}` : null,
    ]
      .filter(Boolean)
      .join(' · ') || 'No tools',
    showContextChips:
      builtInToolServers.length > 0 ||
      selectedExtraToolChips.length > 0 ||
      toolInventory.workspaceLocalTools.length > 0 ||
      view.installedSkills.length > 0,
  };
}

export function buildPromptHistory(
  messages: readonly StructuredMessage[],
  limit = 100,
): string[] {
  const history: string[] = [];
  for (const message of messages) {
    if (message.role !== 'user') continue;
    const content = typeof message.content === 'string' ? message.content : '';
    if (!content.trim()) continue;
    if (history[history.length - 1] === content) continue;
    history.push(content);
  }
  return history.length > limit ? history.slice(-limit) : history;
}

export function buildContextIndicatorModel(view: SidebarViewState): ContextIndicatorModel | null {
  return buildChatContextIndicatorModel({
    chat: view.chat,
    usage: view.chatUsage,
    resolved: view.resolved,
    llms: view.llms,
  });
}

export function buildWorkspaceSessionChipModel(view: SidebarViewState): WorkspaceSessionChipModel | null {
  return buildWorkspaceSessionIdentityModel({
    workspaceLabel: view.workspaceLabel,
    workspacePath: view.workspacePath,
    workspaceId: view.activeWorkspaceId,
    chatId: view.activeChatId,
    runtimeUrl: view.runtimeUrl,
    runtimeReady: view.runtimeStatus === 'ready',
    hasChat: Boolean(view.chat),
  });
}

export function buildSlashCommandUiSuggestions(
  input: string,
  installedSkills: readonly SkillInfo[] = [],
  skillLimit = 50,
): SlashCommandUiSuggestion[] {
  const trigger = findTrailingSlashCommandTrigger(input);
  if (!trigger) return [];

  const query = trigger.query.toLowerCase();
  const commandSuggestions = DESKTOP_SLASH_COMMANDS
    .map((command, index) => {
      if (!query) return { command, score: 0, index };
      const name = command.label.slice(1).toLowerCase();
      const description = command.description.toLowerCase();
      if (name.startsWith(query)) return { command, score: 0, index };
      if (name.includes(query)) return { command, score: 1, index };
      if (description.includes(query)) return { command, score: 2, index };
      return null;
    })
    .filter((entry): entry is { command: DesktopSlashCommandSuggestion; score: number; index: number } => entry != null)
    .sort((a, b) => a.score - b.score || a.index - b.index)
    .map((entry) => entry.command)
    .slice(0, 8);
  const skillSuggestions = buildRuntimeSkillSlashSuggestions(`/${trigger.query}`, installedSkills, skillLimit)
    .map((suggestion) => ({
      ...suggestion,
      label: suggestion.label.startsWith('/') ? suggestion.label.slice(1) : suggestion.label,
    }));
  return [...commandSuggestions, ...skillSuggestions];
}
