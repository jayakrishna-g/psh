import { useCallback, useMemo, useState } from 'react';
import { acceptChatPlan, type PlanAcceptMode } from 'cairnly-runtime-bindings/api';
import { desktopStreamManager } from '@/lib/desktop-stream-manager';
import { useChatSummary, useStreamingMessages } from '@/features/chat/hooks/use-stream-state';
import { useRuntimeUrlForWorkspace } from '@/providers/host-state-provider';
import type { StructuredMessage } from 'cairnly-runtime-bindings/structured';
import { settle } from '@/lib/settle';

/**
 * Shared acceptance wiring for the latest plan in a chat.
 *
 * Returns the latest plan message plus the acceptance action and its
 * pending/error state. Used by both ``PlanPanel`` (read-only viewer
 * in the dock) and ``PlanComposerPill`` (action surface above the composer).
 */
export function usePlanActions(workspaceId: string, chatId: string) {
  const runtimeUrl = useRuntimeUrlForWorkspace(workspaceId);
  const chat = useChatSummary(workspaceId, chatId);
  const { messages } = useStreamingMessages(workspaceId, chatId);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const latestPlan = useMemo<StructuredMessage | null>(() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === 'plan') return messages[i];
    }
    return null;
  }, [messages]);

  const slug = latestPlan?.plan?.slug ?? '';
  const isActive = latestPlan?.plan?.isActive ?? false;

  const acceptPlan = useCallback(async (mode: PlanAcceptMode = 'edit', harnessId?: string, llmId?: string | null) => {
    if (!chat || !runtimeUrl || !slug) return;
    setBusy(true);
    setError(null);
    const accepted = await settle(async () => {
      const result = await acceptChatPlan(
        runtimeUrl,
        workspaceId,
        chatId,
        slug,
        mode,
        harnessId,
        llmId,
      );
      const acceptedMode = result.harness_mode === 'dangerous-edit' ? 'dangerous-edit' : 'edit';
      const switched = harnessId !== undefined
        && harnessId !== (chat.composer_preferences?.harness_id ?? 'cairnly');
      const prefs = {
        ...chat.composer_preferences,
        mode: acceptedMode,
        auto_mode: result.auto_mode,
        // Option ids belong to one agent: the runtime's answer is the new agent's own.
        harness_options: result.harness_options ?? (switched ? {} : chat.composer_preferences?.harness_options),
        ...(switched ? { harness_id: harnessId, incognito: false } : {}),
        // A chat that ran only external agents has no model yet, and Cairnly needs one.
        ...(switched && harnessId === 'cairnly' ? { llm_id: llmId ?? null } : {}),
      };
      const target = { workspaceId, runtimeUrl, chatId };
      desktopStreamManager.updateChat(target, {
        ...chat,
        composer_preferences: prefs,
        pending_plan_slug: null,
      });
      void desktopStreamManager.send(target, result.next_prompt, prefs);
    });
    if (!accepted.ok) {
      const e = accepted.error;
      setError(e instanceof Error ? e.message : String(e));
    }
    setBusy(false);
  }, [chat, runtimeUrl, slug, workspaceId, chatId]);

  return {
    latestPlan,
    isActive,
    currentHarnessId: chat?.composer_preferences?.harness_id ?? 'cairnly',
    currentLlmId: chat?.composer_preferences?.llm_id,
    busy,
    error,
    acceptPlan,
  };
}
