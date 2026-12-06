import type { ComposerPreferences } from 'cairnly-runtime-bindings';
import {
  buildNextComposerPreferences,
  getComposerOverrideBlockReason,
  resetComposerPreferencesForMode,
  toggleMcpServerPreference,
} from 'cairnly-runtime-bindings/composer-preferences';
import type { StoreMcpServer } from 'cairnly-runtime-bindings/types';

export function getOverrideBlockReason(
  current: ComposerPreferences,
  overridesEnabled: boolean,
): string | null {
  return getComposerOverrideBlockReason(current, overridesEnabled);
}

export function resetComposerPreferencesForService(
  current: ComposerPreferences,
  selectedMode: string | null,
): ComposerPreferences {
  return resetComposerPreferencesForMode(current, selectedMode);
}

export function toggleExtraToolServer(
  current: ComposerPreferences,
  serverId: string,
  nextChecked: boolean,
): ComposerPreferences {
  const nextIds = nextChecked
    ? Array.from(new Set([...current.extra_tool_server_ids, serverId]))
    : current.extra_tool_server_ids.filter((currentId) => currentId !== serverId);

  return buildNextComposerPreferences(current, {
    extra_tool_server_ids: nextIds,
  });
}

export function toggleMcpToolServer(
  current: ComposerPreferences,
  server: StoreMcpServer,
  nextChecked: boolean,
): ComposerPreferences {
  return toggleMcpServerPreference(current, server, nextChecked);
}
