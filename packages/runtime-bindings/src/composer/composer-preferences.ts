import { normalizeComposerPreferences } from '../runtime-api/api.js';
import { isBuiltInRuntimeModeId, normalizeRuntimeModeId } from './composer-modes.js';
import type { ComposerPreferences, StoreMcpServer } from '../core/types.js';

export const DEFAULT_COMPOSER_PREFERENCES: ComposerPreferences = {
  harness_id: 'cairnly',
  mode: null,
  llm_id: null,
  incognito: false,
  auto_mode: false,
  thinking_level: null,
  extra_tool_server_ids: [],
  disabled_mcp_server_ids: [],
};

function normalizeList(values: readonly string[] | undefined | null): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const value of values ?? []) {
    const normalized = value.trim();
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
  }
  return out;
}

export function buildNextComposerPreferences(
  current: ComposerPreferences,
  patch: Partial<ComposerPreferences>,
): ComposerPreferences {
  return normalizeComposerPreferences({
    harness_id: patch.harness_id !== undefined ? patch.harness_id : current.harness_id,
    mode: patch.mode !== undefined ? patch.mode : current.mode,
    llm_id: patch.llm_id !== undefined ? patch.llm_id : current.llm_id,
    incognito:
      patch.incognito !== undefined
        ? patch.incognito
        : current.incognito,
    auto_mode:
      patch.auto_mode !== undefined ? patch.auto_mode : current.auto_mode,
    thinking_level:
      patch.thinking_level !== undefined ? patch.thinking_level : current.thinking_level,
    extra_tool_server_ids:
      patch.extra_tool_server_ids !== undefined
        ? patch.extra_tool_server_ids
        : current.extra_tool_server_ids,
    disabled_mcp_server_ids:
      patch.disabled_mcp_server_ids !== undefined
        ? patch.disabled_mcp_server_ids
        : current.disabled_mcp_server_ids,
    harness_options:
      patch.harness_options !== undefined ? patch.harness_options : current.harness_options,
  });
}

export function resetComposerPreferencesForMode(
  current: ComposerPreferences,
  mode: string | null,
): ComposerPreferences {
  return buildNextComposerPreferences(current, {
    mode,
    llm_id: null,
    extra_tool_server_ids: [],
  });
}

export function buildLlmComposerPreferences(
  current: ComposerPreferences,
  llmId: string | null,
): ComposerPreferences {
  return buildNextComposerPreferences(current, {
    llm_id: llmId,
  });
}

export function buildExtraToolComposerPreferences(
  current: ComposerPreferences,
  serverIds: readonly string[],
): ComposerPreferences {
  return buildNextComposerPreferences(current, {
    extra_tool_server_ids: normalizeList(serverIds),
  });
}

export function getComposerOverrideBlockReason(
  current: ComposerPreferences,
  overridesEnabled: boolean,
): string | null {
  const modeId = normalizeRuntimeModeId(current.mode);
  if (isBuiltInRuntimeModeId(modeId)) {
    return null;
  }
  if (!overridesEnabled) {
    return 'Mode defaults only for the selected mode.';
  }
  return null;
}

export function areComposerOverridesEnabled(
  current: ComposerPreferences,
  overridesEnabled: boolean,
): boolean {
  return getComposerOverrideBlockReason(current, overridesEnabled) === null;
}

export function isRuntimeManagedMcpServer(
  server: Pick<StoreMcpServer, 'runtime_managed' | 'source' | 'enabled_by_default'>,
): boolean {
  return server.runtime_managed === true ||
    server.enabled_by_default === true ||
    server.source === 'runtime';
}

export function isMcpServerEnabledByPreferences(
  preferences: ComposerPreferences,
  server: StoreMcpServer,
): boolean {
  if (isRuntimeManagedMcpServer(server)) {
    return server.enabled !== false &&
      !(preferences.disabled_mcp_server_ids ?? []).includes(server.server_id);
  }
  return preferences.extra_tool_server_ids.includes(server.server_id);
}

export function toggleMcpServerPreference(
  preferences: ComposerPreferences,
  server: StoreMcpServer,
  enabled: boolean,
): ComposerPreferences {
  if (isRuntimeManagedMcpServer(server)) {
    const currentDisabled = preferences.disabled_mcp_server_ids ?? [];
    const disabled_mcp_server_ids = enabled
      ? currentDisabled.filter((id) => id !== server.server_id)
      : normalizeList([...currentDisabled, server.server_id]);
    return buildNextComposerPreferences(preferences, { disabled_mcp_server_ids });
  }

  const extra_tool_server_ids = enabled
    ? normalizeList([...preferences.extra_tool_server_ids, server.server_id])
    : preferences.extra_tool_server_ids.filter((id) => id !== server.server_id);
  return buildNextComposerPreferences(preferences, { extra_tool_server_ids });
}
