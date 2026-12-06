import { useEffect } from 'react';
import { useQuery } from '@tanstack/react-query';
import { fetchExecutionHarnessCommands, fetchExecutionHarnessOptions } from 'cairnly-runtime-bindings/api';
import type { HarnessCommand, HarnessOption } from 'cairnly-runtime-bindings/types';
import { queryKeys } from '@/lib/query-keys';
import {
  rememberedHarnessCommands,
  rememberedHarnessOptions,
  rememberHarnessCommands,
  rememberHarnessOptions,
} from '../lib/harness-composer-cache';

const NO_OPTIONS: HarnessOption[] = [];
const NO_PICKS: Record<string, string | boolean> = {};
const NO_COMMANDS: HarnessCommand[] = [];

/**
 * An external harness's own settings (model, mode, effort) for the composer.
 * The chat's picks are part of the question, because what an agent offers
 * depends on them (Qoder adds effort for a reasoning model). The first read
 * may start the agent to ask it, so answers are kept for minutes, and the
 * previous answer stays on screen while a new pick is asked about. A chat
 * with no answer yet draws what the agent last offered (in any chat, before
 * a restart too) while it is asked in the background.
 */
export function useHarnessOptions(
  runtimeUrl: string | null,
  harnessId: string,
  workspaceId: string | null,
  chatId: string | null,
  picks: Record<string, string | boolean> = NO_PICKS,
) {
  const query = useQuery({
    queryKey: queryKeys.executionHarnessOptions(runtimeUrl, harnessId, workspaceId, chatId, picks),
    queryFn: () => fetchExecutionHarnessOptions(runtimeUrl!, harnessId, { workspaceId, chatId, picks }),
    enabled: harnessId !== 'cairnly' && Boolean(runtimeUrl),
    staleTime: 5 * 60_000,
    retry: false,
    placeholderData: (previous) => previous ?? rememberedHarnessOptions(harnessId, picks),
  });
  const answered = query.isPlaceholderData ? undefined : query.data;
  useEffect(() => {
    if (answered) rememberHarnessOptions(harnessId, answered);
  }, [answered, harnessId]);
  return {
    options: query.data ?? NO_OPTIONS,
    error: query.data ? null : query.error,
    isLoading: query.isPending && query.fetchStatus !== 'idle',
    isFetching: query.isFetching,
    refresh: () => { void query.refetch(); },
  };
}

/** An external agent's own slash commands, for the composer's `/` menu. */
export function useHarnessCommands(
  runtimeUrl: string | null,
  harnessId: string,
  workspaceId: string | null,
  chatId: string | null,
): HarnessCommand[] {
  const query = useQuery({
    queryKey: ['execution-harness-commands', runtimeUrl, harnessId, workspaceId, chatId] as const,
    queryFn: () => fetchExecutionHarnessCommands(runtimeUrl!, harnessId, { workspaceId, chatId }),
    enabled: harnessId !== 'cairnly' && Boolean(runtimeUrl),
    staleTime: 5 * 60_000,
    retry: false,
    placeholderData: (previous) => previous ?? rememberedHarnessCommands(harnessId),
  });
  const answered = query.isPlaceholderData ? undefined : query.data;
  useEffect(() => {
    if (answered) rememberHarnessCommands(harnessId, answered);
  }, [answered, harnessId]);
  return query.data ?? NO_COMMANDS;
}
