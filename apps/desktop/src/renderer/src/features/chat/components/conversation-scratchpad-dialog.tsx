import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useDebouncedValue } from '@tanstack/react-pacer';
import { useTranslation } from 'react-i18next';
import { MessageSquareText, CircleAlertIcon, LoaderIcon, SearchIcon } from 'lucide-react';
import type {
  ScratchpadConversationCandidate,
  ScratchpadController,
} from 'cairnly-runtime-bindings/scratchpad';

import { Alert, AlertDescription, AlertTitle } from '@/ui/alert';
import { Button } from '@/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/ui/dialog';
import { EmptyState } from '@/ui/empty-state';
import { Field, FieldGroup, FieldLabel } from '@/ui/form-field';
import { Input } from '@/ui/input';
import { ScrollArea } from '@/ui/scroll-area';
import { Separator } from '@/ui/separator';
import { Skeleton } from '@/ui/skeleton';
import { queryKeys } from '@/lib/query-keys';
import {
  beginLatestScratchpadRequest,
  invalidateScratchpadRequests,
} from '../scratchpad/latest-request';
import { settle } from '@/lib/settle';

const SEARCH_DEBOUNCE_MS = 250;
const CONVERSATION_LIMIT = 50;

type ConversationScratchpadDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  runtimeUrl: string | null;
  workspaceId: string | null;
  controller: ScratchpadController | null;
  currentChatId: string | null;
  disabled?: boolean;
  onSelect: (
    chat: ScratchpadConversationCandidate,
    signal: AbortSignal,
  ) => Promise<void>;
};

function formatConversationDate(value: string | undefined): string | null {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.valueOf())) return null;
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(date);
}

export function ConversationScratchpadDialog({
  open,
  onOpenChange,
  runtimeUrl,
  workspaceId,
  controller,
  currentChatId,
  disabled = false,
  onSelect,
}: ConversationScratchpadDialogProps) {
  const { t } = useTranslation('chat');
  const [query, setQuery] = useState('');
  // The search waits for typing to pause; a cleared box, or a closed dialog,
  // goes back to recent conversations at once.
  const searchTerm = open ? query.trim() : '';
  const [debouncedQuery, debouncer] = useDebouncedValue(searchTerm, {
    wait: searchTerm ? SEARCH_DEBOUNCE_MS : 0,
  });
  const [selectedChatId, setSelectedChatId] = useState<string | null>(null);
  const [selectionError, setSelectionError] = useState<string | null>(null);
  const selectionGenerationRef = useRef(0);
  const selectionAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    if (!open) {
      setQuery('');
      setSelectedChatId(null);
      setSelectionError(null);
      invalidateScratchpadRequests(selectionGenerationRef);
      selectionAbortRef.current?.abort();
      selectionAbortRef.current = null;
    }
  }, [open]);

  const conversationsQuery = useQuery({
    queryKey: queryKeys.scratchpadConversations(runtimeUrl, workspaceId, debouncedQuery),
    queryFn: async () => (
      debouncedQuery
        ? controller!.searchConversations(debouncedQuery, CONVERSATION_LIMIT)
        : controller!.listRecentConversations(CONVERSATION_LIMIT)
    ).then((response) => response.items),
    enabled: open && !disabled && controller !== null,
    staleTime: 10_000,
  });

  const conversations = useMemo(
    () => (conversationsQuery.data ?? []).filter((chat) => chat.chatId !== currentChatId),
    [conversationsQuery.data, currentChatId],
  );

  const handleOpenChange = useCallback((nextOpen: boolean) => {
    if (!nextOpen) {
      invalidateScratchpadRequests(selectionGenerationRef);
      selectionAbortRef.current?.abort();
      selectionAbortRef.current = null;
    }
    onOpenChange(nextOpen);
  }, [onOpenChange]);

  const select = useCallback(async (chat: ScratchpadConversationCandidate) => {
    if (!open || disabled) return;
    const isCurrentSelection = beginLatestScratchpadRequest(selectionGenerationRef);
    selectionAbortRef.current?.abort();
    const abortController = new AbortController();
    selectionAbortRef.current = abortController;
    setSelectedChatId(chat.chatId);
    setSelectionError(null);
    const settled = await settle(async () => {
      await onSelect(chat, abortController.signal);
      if (isCurrentSelection() && !abortController.signal.aborted) handleOpenChange(false);
    });
    if (!settled.ok) {
      const cause = settled.error;
      if (isCurrentSelection() && !abortController.signal.aborted) {
        setSelectionError(
          cause instanceof Error ? cause.message : t('scratchpad_conversation_add_failed'),
        );
      }
    }
    if (selectionAbortRef.current === abortController) selectionAbortRef.current = null;
    if (isCurrentSelection() && !abortController.signal.aborted) setSelectedChatId(null);
  }, [disabled, handleOpenChange, onSelect, open, t]);

  const queryError = conversationsQuery.error instanceof Error
    ? conversationsQuery.error.message
    : conversationsQuery.isError
      ? t('scratchpad_conversation_load_failed')
      : null;
  const error = selectionError ?? queryError;
  const hasQuery = query.trim().length > 0;
  const isLoading = conversationsQuery.isPending
    || conversationsQuery.isFetching
    || query.trim() !== debouncedQuery;

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="flex h-[min(76vh,40rem)] max-w-2xl flex-col gap-0 overflow-hidden p-0">
        <DialogHeader className="px-6 pb-4 pt-6 text-left">
          <DialogTitle className="flex items-center gap-2">
            <MessageSquareText aria-hidden />
            {t('scratchpad_conversation_title')}
          </DialogTitle>
          <DialogDescription>
            {t('scratchpad_conversation_description')}
          </DialogDescription>
        </DialogHeader>

        <div className="px-6 pb-4">
          <form
            onSubmit={(event) => {
              event.preventDefault();
              debouncer.flush();
            }}
          >
            <FieldGroup>
              <Field data-disabled={!controller || disabled || undefined}>
                <FieldLabel className="sr-only" htmlFor="scratchpad-conversation-search">
                  {t('scratchpad_conversation_search_placeholder')}
                </FieldLabel>
                <div className="relative">
                  <SearchIcon size="1em"
                    className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground"
                    aria-hidden
                  />
                  <Input
                    id="scratchpad-conversation-search"
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                    placeholder={t('scratchpad_conversation_search_placeholder')}
                    disabled={!controller || disabled || selectedChatId !== null}
                    maxLength={200}
                    className="h-10 pl-9 pr-9"
                    autoFocus
                  />
                  {isLoading && (
                    <LoaderIcon size="1em"
                      className="absolute right-3 top-1/2 -translate-y-1/2 animate-spin text-muted-foreground"
                      aria-label={t('scratchpad_conversation_loading')}
                    />
                  )}
                </div>
              </Field>
            </FieldGroup>
          </form>
        </div>

        <Separator />

        <div className="flex min-h-0 flex-1 flex-col">
          <div className="flex items-center justify-between gap-3 px-6 py-3">
            <h3 className="text-xs font-medium text-muted-foreground">
              {hasQuery
                ? t('scratchpad_conversation_results')
                : t('scratchpad_conversation_recent')}
            </h3>
            {!isLoading && conversations.length > 0 && (
              <span className="text-xs text-muted-foreground">{conversations.length}</span>
            )}
          </div>

          {error && (
            <div className="px-6 pb-3">
              <Alert variant="destructive">
                <CircleAlertIcon size="1em" aria-hidden />
                <AlertTitle>
                  {selectionError
                    ? t('scratchpad_conversation_add_error_title')
                    : t('scratchpad_conversation_error_title')}
                </AlertTitle>
                <AlertDescription className="flex items-center justify-between gap-3">
                  <span>{error}</span>
                  {!selectionError && queryError && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={conversationsQuery.isFetching || disabled}
                      onClick={() => {
                        setSelectionError(null);
                        void conversationsQuery.refetch();
                      }}
                    >
                      {t('retry')}
                    </Button>
                  )}
                </AlertDescription>
              </Alert>
            </div>
          )}

          <ScrollArea className="min-h-0 flex-1 px-3 pb-3">
            <div className="flex flex-col gap-1">
              {isLoading && !error && Array.from({ length: 5 }, (_, index) => (
                <div key={index} className="flex items-center gap-3 px-3 py-2.5">
                  <Skeleton className="size-9 shrink-0" />
                  <div className="flex min-w-0 flex-1 flex-col gap-2">
                    <Skeleton className="h-3.5 w-2/3" />
                    <Skeleton className="h-3 w-1/3" />
                  </div>
                </div>
              ))}

              {!isLoading && conversations.map((chat) => {
                const title = chat.title.trim() || t('scratchpad_conversation_untitled');
                const updatedAt = formatConversationDate(
                  chat.updatedAt ?? chat.createdAt ?? undefined,
                );
                return (
                  <Button
                    key={chat.chatId}
                    type="button"
                    variant="ghost"
                    disabled={disabled || selectedChatId !== null}
                    className="h-auto w-full justify-start gap-3 px-3 py-2.5 text-left"
                    onClick={() => void select(chat)}
                  >
                    <span className="flex size-9 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground">
                      <MessageSquareText aria-hidden />
                    </span>
                    <span className="flex min-w-0 flex-1 flex-col items-start gap-0.5">
                      <span className="w-full truncate font-medium">{title}</span>
                      <span className="w-full truncate text-xs text-muted-foreground">
                        {updatedAt
                          ? `${chat.workspaceLabel} · ${updatedAt}`
                          : chat.workspaceLabel}
                      </span>
                    </span>
                    {selectedChatId === chat.chatId && (
                      <LoaderIcon size="1em" className="animate-spin" aria-hidden />
                    )}
                  </Button>
                );
              })}

              {!isLoading && conversations.length === 0 && !error && (
                <EmptyState
                  icon={MessageSquareText}
                  title={hasQuery
                    ? t('scratchpad_conversation_no_results')
                    : t('scratchpad_conversation_empty')}
                />
              )}
            </div>
          </ScrollArea>
        </div>
      </DialogContent>
    </Dialog>
  );
}
