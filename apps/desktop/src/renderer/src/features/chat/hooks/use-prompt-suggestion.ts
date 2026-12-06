import { useQuery } from '@tanstack/react-query';
import { suggestNextPrompt } from 'cairnly-runtime-bindings/api';
import { queryKeys } from '@/lib/query-keys';

type SuggestionTarget = { runtimeUrl: string; workspaceId: string; chatId: string };

/**
 * The user's likely next prompt after the chat's newest reply, while `enabled`.
 *
 * The runtime answers once per reply (the chat's own model, cached there), so
 * this asks once per reply id and keeps the answer. A call that fails is an
 * error rather than an answer: it is asked once more, and again when the chat
 * is next shown. Nothing is offered while not `enabled`, not even an answer
 * already fetched.
 */
export function usePromptSuggestion(
  target: SuggestionTarget | null,
  replyId: string | null,
  enabled: boolean,
): string | null {
  const { data } = useQuery({
    queryKey: queryKeys.promptSuggestion(
      target?.runtimeUrl ?? null,
      target?.workspaceId ?? '',
      target?.chatId ?? '',
      replyId ?? '',
    ),
    queryFn: () => suggestNextPrompt(target!.runtimeUrl, target!.workspaceId, target!.chatId, replyId!),
    enabled: enabled && target !== null && replyId !== null,
    staleTime: Infinity,
    retry: 1,
    refetchOnWindowFocus: false,
  });
  return enabled && data?.message_id === replyId ? data.prompt : null;
}
