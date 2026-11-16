import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from "react";
import { settle } from "@/lib/settle";
import {
  useInfiniteQuery,
  useQuery,
  useQueryClient,
  type InfiniteData,
} from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import {
  ArrowDown,
  ArrowUp,
  BotMessageSquare as Bot,
  Loader2,
  Plus,
  RotateCw,
  Search,
  Square,
  X,
} from "lucide-react";
import { isRuntimeError } from "zod-runtime-bindings/api";
import { cn } from "@/lib/utils";
import { Button } from "@/ui/button";
import { Badge } from "@/ui/badge";
import { PanelHeader, PanelToolbar } from "@/ui/panel";
import { SidebarReopenControl } from "@/shell/SidebarReopenControl";
import { shouldUseCustomTitleBar } from "@/shell/custom-title-bar";
import { useDesktopTitleBarSlot } from "@/shell/desktop-titlebar-slot";
import { EmptyState, InlineError } from "@/ui/empty-state";
import { Field, FieldGroup, FieldLabel } from "@/ui/form-field";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
  InputGroupTextarea,
} from "@/ui/input-group";
import { Marker, MarkerContent } from "@/ui/marker";
import { Kbd } from "@/ui/kbd";
import { Skeleton } from "@/ui/skeleton";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/ui/tooltip";
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
  useMessageScroller,
} from "@/ui/message-scroller";
import { BotConversationHeader } from "./BotConversationHeader";
import { BotDirectoryList } from "./BotDirectoryList";
import { PersonalBotDialog } from "./PersonalBotDialog";
import { BotMessageGroup } from "./BotMessages";
import { groupBotMessages } from "./group-messages";
import {
  botConversationIdentity,
  mergeCompletionHistory,
} from "./conversation-state";
import { useCompletionReply } from "./use-completion-reply";
import {
  fetchBots,
  fetchBotMetadata,
  fetchBotMessages,
  type CompanyBot,
  type BotsConnection,
  type BotConversationPage,
  type BotMessage,
} from "./api";

type BotDraft = { text: string; requestId?: string; error?: unknown };
const emptyDraft: BotDraft = { text: "" };

function useBotError(error: unknown) {
  const { t } = useTranslation("bots");
  if (!error) return null;
  if (isRuntimeError(error)) {
    if (error.code === "bots_config_invalid") return t("config_error");
    if (error.code === "bots_catalog_unavailable")
      return t("catalog_unavailable");
    if (
      error.code === "bots_credentials_missing" ||
      error.code === "bots_endpoint_auth"
    )
      return t("endpoint_auth_error");
    if (error.code === "bots_reply_active") return t("reply_active");
    if (error.code === "bots_storage_unavailable") return t("storage_error");
    if (error.code === "bots_stream_disconnected")
      return t("reply_disconnected");
    if (
      error.code === "bots_stream_protocol" ||
      error.code === "bots_endpoint_protocol"
    )
      return t("reply_protocol_error");
    if (error.code === "bots_endpoint_timeout") return t("reply_timeout");
    if (error.code === "bots_endpoint_rate_limited")
      return t("endpoint_rate_limited");
    if (
      error.code === "bots_endpoint_unavailable" ||
      error.code === "bots_runtime_stopping"
    )
      return t("endpoint_unavailable");
    if (error.status === 403) return t("permission_required");
    if (error.status === 412) return t("sign_in_required");
    if (error.status === 409) return t("account_changed");
    if (error.status === 404) return t("unavailable");
    if (error.status === 429) return t("rate_limited");
  }
  return t("request_failed");
}

export function BotsContent({
  connection,
  selectedId,
  onSelect,
}: {
  connection: BotsConnection;
  selectedId: string | null;
  onSelect: (id: string | null) => void;
}) {
  const { t } = useTranslation("bots");
  const [filter, setFilter] = useState("");
  const [query, setQuery] = useState("");
  const [personalDialog, setPersonalDialog] = useState<
    "add" | CompanyBot | null
  >(null);
  const [wasConnected, setWasConnected] = useState(connection.enabled);
  if (wasConnected !== connection.enabled) {
    setWasConnected(connection.enabled);
    setPersonalDialog(null);
  }
  useEffect(() => {
    const timer = setTimeout(() => setQuery(filter.trim()), 300);
    return () => clearTimeout(timer);
  }, [filter]);
  const queries = useQueryClient();
  const [drafts, setDrafts] = useState(() => new Map<string, BotDraft>());
  const searchInput = useRef<HTMLInputElement>(null);
  const botButtons = useRef(new Map<string, HTMLButtonElement>());
  const lastSelected = useRef<string | null>(null);
  const catalog = useInfiniteQuery({
    queryKey: [
      "bots",
      connection.key,
      connection.accountId,
      connection.runtimeUrl,
      query,
    ],
    queryFn: ({ signal, pageParam }) =>
      fetchBots(connection, signal, query, pageParam),
    initialPageParam: null as string | null,
    getNextPageParam: (page) =>
      page.has_more ? (page.page_token ?? undefined) : undefined,
    enabled: connection.enabled,
    retry: false,
    staleTime: 60_000,
  });
  const error = useBotError(catalog.error);
  const bots = useMemo(
    () => [
      ...new Map(
        catalog.data?.pages
          .flatMap((page) => page.items)
          .map((bot) => [bot.id, bot]),
      ).values(),
    ],
    [catalog.data],
  );
  const [known, setKnown] = useState(() => ({
    source: catalog.data,
    bots: new Map<string, CompanyBot>(),
  }));
  if (known.source !== catalog.data) {
    const next = new Map(known.bots);
    for (const bot of bots) next.set(bot.id, bot);
    for (const id of next.keys()) {
      if (next.size <= 500) break;
      if (id !== selectedId) next.delete(id);
    }
    setKnown({ source: catalog.data, bots: next });
  }
  const remembered = selectedId ? known.bots.get(selectedId) : undefined;
  const metadata = useQuery({
    queryKey: [
      "bot-metadata",
      connection.key,
      connection.accountId,
      connection.runtimeUrl,
      selectedId,
    ],
    queryFn: ({ signal }) => fetchBotMetadata(connection, selectedId!, signal),
    enabled: Boolean(
      connection.enabled &&
        selectedId &&
        !remembered &&
        !bots.some((bot) => bot.id === selectedId) &&
        !catalog.isPending,
    ),
    retry: false,
    staleTime: 60_000,
  });
  const selected = connection.enabled
    ? (bots.find((bot) => bot.id === selectedId) ?? remembered ?? metadata.data)
    : undefined;
  const customTitleBar = shouldUseCustomTitleBar();
  const titlebarSlot = useMemo(
    () =>
      customTitleBar && !selected
        ? { title: t("title"), titleLabel: t("title") }
        : null,
    [customTitleBar, selected, t],
  );
  const titlebarContent = useDesktopTitleBarSlot(titlebarSlot);
  const needle = filter.trim().toLocaleLowerCase();
  const visible = bots.filter((bot) =>
    `${bot.name} ${bot.description}`.toLocaleLowerCase().includes(needle),
  );
  useEffect(() => {
    if (selected) lastSelected.current = selected.id;
    else if (!selectedId && lastSelected.current) {
      (
        botButtons.current.get(lastSelected.current) ?? searchInput.current
      )?.focus();
      lastSelected.current = null;
    }
  }, [selected, selectedId]);

  return (
    <>
      {personalDialog && connection.enabled && (
        <PersonalBotDialog
          connection={connection}
          remove={personalDialog === "add" ? undefined : personalDialog}
          onClose={() => setPersonalDialog(null)}
          onAdded={(bot) => {
            setFilter("");
            setKnown((previous) => ({
              ...previous,
              bots: new Map(previous.bots).set(bot.id, bot),
            }));
            void queries.invalidateQueries({
              queryKey: [
                "bots",
                connection.key,
                connection.accountId,
                connection.runtimeUrl,
              ],
            });
            void queries.invalidateQueries({
              predicate: (entry) => entry.queryKey.includes("composer-bots"),
            });
            onSelect(bot.id);
          }}
          onRemoved={(id) => {
            setKnown((previous) => {
              const next = new Map(previous.bots);
              next.delete(id);
              return { ...previous, bots: next };
            });
            queries.removeQueries({
              queryKey: [
                "bot-metadata",
                connection.key,
                connection.accountId,
                connection.runtimeUrl,
                id,
              ],
            });
            void queries.invalidateQueries({
              queryKey: [
                "bots",
                connection.key,
                connection.accountId,
                connection.runtimeUrl,
              ],
            });
            void queries.invalidateQueries({
              predicate: (entry) => entry.queryKey.includes("composer-bots"),
            });
            if (selectedId === id) onSelect(null);
          }}
        />
      )}
      {titlebarContent}
      <div className="bots-view flex min-h-0 flex-1 overflow-hidden">
        <aside
          aria-label={t("directory_title")}
          className={cn(
            "flex min-h-0 w-full flex-col border-border/60 bg-background md:w-64 lg:w-72 md:shrink-0 md:border-r md:has-[.traffic-light]:w-96",
            selected && "hidden md:flex",
          )}
        >
          <PanelHeader className="drag h-11 gap-2 px-3">
            {!customTitleBar && <SidebarReopenControl />}
            <h1 className="sr-only">{t("title")}</h1>
            <FieldGroup className="no-drag min-w-0 flex-1">
              <Field>
                <FieldLabel htmlFor="bots-search" className="sr-only">
                  {t("search")}
                </FieldLabel>
                <InputGroup
                  variant="plain"
                  className="surface-glass has-[[data-slot=input-group-control]:focus-visible]:ring-1 has-[[data-slot=input-group-control]:focus-visible]:ring-ring/50"
                >
                  <InputGroupInput
                    ref={searchInput}
                    id="bots-search"
                    className="h-7 px-2"
                    placeholder={t("search")}
                    value={filter}
                    maxLength={50}
                    onChange={(event) => setFilter(event.target.value)}
                  />
                  <InputGroupAddon className="pl-2">
                    <Search className="size-3.5" aria-hidden />
                  </InputGroupAddon>
                  {filter && (
                    <InputGroupAddon align="inline-end" className="pr-1">
                      <Button
                        variant="ghost-muted"
                        size="icon-xs"
                        aria-label={t("clear_search")}
                        onClick={() => {
                          setFilter("");
                          searchInput.current?.focus();
                        }}
                      >
                        <X aria-hidden />
                      </Button>
                    </InputGroupAddon>
                  )}
                </InputGroup>
              </Field>
            </FieldGroup>
            <PanelToolbar className="shrink-0">
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      aria-label={t("add_bot")}
                      disabled={!connection.enabled}
                      onClick={() => setPersonalDialog("add")}
                    >
                      <Plus aria-hidden />
                    </Button>
                  }
                />
                <TooltipContent>{t("add_bot")}</TooltipContent>
              </Tooltip>
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      aria-label={t("refresh_directory")}
                      disabled={!connection.enabled || catalog.isFetching}
                      onClick={() => void catalog.refetch()}
                    >
                      <RotateCw
                        aria-hidden
                        className={cn(
                          catalog.isFetching &&
                            "animate-spin motion-reduce:animate-none",
                        )}
                      />
                    </Button>
                  }
                />
                <TooltipContent>{t("refresh_directory")}</TooltipContent>
              </Tooltip>
            </PanelToolbar>
          </PanelHeader>
          <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-4 pt-2">
            {!connection.enabled ? (
              <EmptyState
                title={t("connect_title")}
                description={t("connect_hint")}
              />
            ) : catalog.isPending ? (
              <div
                role="status"
                aria-label={t("loading_bots")}
                className="flex flex-col gap-3 p-2"
              >
                <Skeleton className="h-12 w-full" />
                <Skeleton className="h-12 w-full" />
              </div>
            ) : error ? (
              <div className="flex flex-col items-start gap-3 p-2">
                <InlineError role="alert" message={error} />
                <Button
                  variant="outline"
                  size="sm"
                  disabled={catalog.isFetching}
                  onClick={() => void catalog.refetch()}
                >
                  {t("retry")}
                </Button>
              </div>
            ) : visible.length === 0 ? (
              <EmptyState
                title={needle ? t("no_matches") : t("no_bots")}
                description={needle ? t("search_hint") : t("no_bots_hint")}
              />
            ) : (
              <BotDirectoryList
                bots={visible}
                selectedId={selectedId}
                onSelect={onSelect}
                buttonRefs={botButtons}
              />
            )}
            {catalog.hasNextPage && (
              <Button
                variant="ghost"
                size="sm"
                className="mt-2 w-full"
                disabled={catalog.isFetchingNextPage}
                onClick={() => void catalog.fetchNextPage()}
              >
                {t("load_more_bots")}
              </Button>
            )}
            {catalog.data?.pages.at(-1)?.has_more && !catalog.hasNextPage && (
              <p className="p-3 text-xs text-muted-foreground">
                {t("catalog_incomplete")}
              </p>
            )}
          </div>
          <div className="flex shrink-0 items-start gap-2 px-3 pb-2 pt-1.5 text-muted-foreground">
            <Badge aria-hidden variant="secondary" size="sm">
              @bot
            </Badge>
            <div className="min-w-0">
              <p className="text-3xs font-medium">{t("available_in_chat")}</p>
              <p className="text-3xs">{t("mention_hint")}</p>
            </div>
          </div>
        </aside>
        <main
          className={cn(
            "min-h-0 min-w-0 flex-1 flex-col bg-background",
            selected ? "flex" : "hidden md:flex",
          )}
        >
          {selected ? (
            <MessageScrollerProvider
              key={`${connection.key}:${botConversationIdentity(selected)}`}
              autoScroll
              defaultScrollPosition="end"
            >
              <BotConversation
                bot={selected}
                connection={connection}
                onBack={() => onSelect(null)}
                onRemove={
                  selected.source === "personal"
                    ? () => setPersonalDialog(selected)
                    : undefined
                }
                draft={
                  drafts.get(botConversationIdentity(selected)) ?? emptyDraft
                }
                onDraftChange={(draft) =>
                  setDrafts((previous) =>
                    new Map(previous).set(
                      botConversationIdentity(selected),
                      draft,
                    ),
                  )
                }
              />
            </MessageScrollerProvider>
          ) : selectedId &&
            !catalog.isPending &&
            !metadata.isFetching &&
            !error ? (
            <EmptyState
              icon={Bot}
              title={t("unavailable_title")}
              description={t("unavailable")}
              actions={
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => onSelect(null)}
                >
                  {t("show_bots")}
                </Button>
              }
            />
          ) : (
            <EmptyState
              icon={Bot}
              title={t("welcome")}
              description={t("choose_bot")}
            />
          )}
        </main>
      </div>
    </>
  );
}

function BotConversation({
  bot,
  connection,
  onBack,
  onRemove,
  draft,
  onDraftChange,
}: {
  bot: CompanyBot;
  connection: BotsConnection;
  onBack: () => void;
  onRemove?: () => void;
  draft: BotDraft;
  onDraftChange: (draft: BotDraft) => void;
}) {
  const { t, i18n } = useTranslation("bots");
  const queryClient = useQueryClient();
  const { scrollToEnd } = useMessageScroller();
  const composerInput = useRef<HTMLTextAreaElement>(null);
  const restoreComposerFocus = useRef(false);
  const sendError = draft.error;
  const pending = useRef<AbortController | null>(null);
  const currentDraft = useRef(draft);
  useLayoutEffect(() => {
    currentDraft.current = draft;
  }, [draft]);
  const queryKey = [
    "bot-messages",
    connection.key,
    connection.accountId,
    connection.runtimeUrl,
    botConversationIdentity(bot),
  ];
  const conversation = useInfiniteQuery({
    queryKey,
    enabled: connection.enabled,
    retry: false,
    initialPageParam: null as string | null,
    queryFn: async ({ signal, pageParam }) => {
      const page = await fetchBotMessages(connection, bot, pageParam, signal);
      const cached =
        queryClient.getQueryData<
          InfiniteData<BotConversationPage, string | null>
        >(queryKey);
      const previous =
        pageParam === null
          ? cached?.pages[0]
          : cached && {
              ...page,
              items: cached.pages.flatMap((item) => item.items),
            };
      return mergeCompletionHistory(page, previous, pageParam === null);
    },
    getNextPageParam: (page) =>
      page.has_more ? (page.page_token ?? undefined) : undefined,
    staleTime: 0,
  });
  const historyError = useBotError(conversation.error);
  const deliveryError = useBotError(sendError);
  const messages = useMemo(() => {
    const items = new Map<string, BotMessage>();
    // Latest-page edits win if an older cursor overlaps that page.
    for (const page of [...(conversation.data?.pages ?? [])].reverse()) {
      for (const message of page.items) items.set(message.id, message);
    }
    return [...items.values()].sort((a, b) => a.created_at - b.created_at);
  }, [conversation.data]);
  const messageGroups = useMemo(() => groupBotMessages(messages), [messages]);
  const completion = useCompletionReply({
    bot,
    connection,
    messages,
    onSnapshot: (snapshot) => {
      queryClient.setQueryData<
        InfiniteData<BotConversationPage, string | null>
      >(queryKey, (previous) => {
        const page = previous?.pages[0] ?? {
          items: [],
          has_more: false,
          page_token: null,
        };
        const ids = new Set(snapshot.messages.map((message) => message.id));
        const latest = mergeCompletionHistory(
          {
            ...page,
            items: [
              ...page.items.filter((message) => !ids.has(message.id)),
              ...snapshot.messages,
            ],
          },
          page,
          false,
        );
        return {
          pageParams: previous?.pageParams ?? [null],
          pages: [latest, ...(previous?.pages.slice(1) ?? [])],
        };
      });
    },
    onAccepted: (text, requestId) => {
      if (
        currentDraft.current.text.trim() === text &&
        currentDraft.current.requestId === requestId
      )
        onDraftChange(emptyDraft);
      scrollToEnd({ behavior: "instant" });
    },
    onSendError: (error, text, requestId) => {
      if (currentDraft.current.text.trim() === text)
        onDraftChange({ ...currentDraft.current, requestId, error });
    },
  });
  const completionError = useBotError(completion.error);
  const composerBusy = completion.connecting;
  const canSend =
    connection.enabled &&
    !completion.active &&
    draft.text.trim().length > 0 &&
    draft.text.trim().length <= 4000;
  useEffect(() => () => pending.current?.abort(), []);
  useEffect(() => {
    if (composerBusy || !restoreComposerFocus.current) return;
    restoreComposerFocus.current = false;
    if (
      connection.isCurrent() &&
      document.hasFocus() &&
      document.activeElement === document.body
    )
      composerInput.current?.focus();
  }, [composerBusy, connection]);

  async function submit(event?: FormEvent) {
    event?.preventDefault();
    if (!canSend || pending.current || !connection.isCurrent()) return;
    restoreComposerFocus.current =
      composerInput.current?.form?.contains(document.activeElement) ?? false;
    const text = draft.text.trim();
    // Keep the same provider UUID on an explicit retry of unchanged text.
    const requestId = draft.requestId ?? crypto.randomUUID();
    const lock = new AbortController();
    pending.current = lock;
    currentDraft.current = { ...draft, requestId, error: null };
    onDraftChange(currentDraft.current);
    const outcome = await settle(() => completion.start(text, requestId));
    if (pending.current === lock) pending.current = null;
    if (!outcome.ok) throw outcome.error;
  }

  return (
    <>
      <BotConversationHeader
        bot={bot}
        onBack={onBack}
        onRemove={onRemove}
        refreshing={conversation.isFetching}
        onRefresh={() => void conversation.refetch()}
      />
      {historyError && (
        <div className="px-4 pt-3">
          <InlineError role="alert" message={historyError} />
        </div>
      )}
      <MessageScroller className="flex-1">
        <MessageScrollerViewport
          role="log"
          aria-label={t("conversation_with", { name: bot.name })}
          aria-live="polite"
          className="ph-no-capture px-4 pb-[calc(var(--bots-composer-overlap)+1rem)] pt-4 outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring sm:px-5 lg:px-6"
        >
          <MessageScrollerContent
            role="presentation"
            className="mx-auto w-full max-w-chat gap-0.5"
          >
            {conversation.hasNextPage && (
              <MessageScrollerItem
                messageId="older-messages"
                className="self-center"
              >
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={conversation.isFetching}
                  onClick={() => void conversation.fetchNextPage()}
                >
                  {t("load_older")}
                </Button>
              </MessageScrollerItem>
            )}
            {conversation.isPending ? (
              <MessageScrollerItem messageId="loading">
                <div
                  role="status"
                  aria-label={t("loading_conversation")}
                  className="flex flex-col gap-4"
                >
                  <Skeleton className="h-16 w-2/3" />
                  <Skeleton className="h-12 w-1/2 self-end" />
                </div>
              </MessageScrollerItem>
            ) : messages.length === 0 && !historyError ? (
              <MessageScrollerItem messageId="empty">
                <EmptyState
                  icon={Bot}
                  title={t("start_conversation", { name: bot.name })}
                  description={bot.description || t("start_hint")}
                />
              </MessageScrollerItem>
            ) : null}
            {messageGroups.map((group, index) => {
              const first = group[0];
              const newDay =
                first.created_at > 0 &&
                (!index ||
                  new Date(first.created_at).toDateString() !==
                    new Date(
                      messageGroups[index - 1][0].created_at,
                    ).toDateString());
              return (
                <MessageScrollerItem
                  key={first.id}
                  messageId={first.id}
                  className="pb-5"
                >
                  {newDay && (
                    <Marker className="mb-4 justify-center text-xs">
                      <MarkerContent>
                        <time
                          dateTime={new Date(first.created_at).toISOString()}
                        >
                          {new Date(first.created_at).toLocaleDateString(
                            i18n.language,
                            { month: "long", day: "numeric", year: "numeric" },
                          )}
                        </time>
                      </MarkerContent>
                    </Marker>
                  )}
                  <BotMessageGroup
                    messages={group}
                    botName={bot.name}
                    onRetry={completion.retry}
                    retryDisabled={completion.active}
                  />
                </MessageScrollerItem>
              );
            })}
          </MessageScrollerContent>
        </MessageScrollerViewport>
        <MessageScrollerButton
          aria-label={t("jump_latest")}
          behavior="instant"
          className="data-[direction=end]:bottom-[calc(var(--bots-composer-overlap)+1rem)] motion-reduce:transition-none"
        >
          <ArrowDown aria-hidden />
        </MessageScrollerButton>
      </MessageScroller>
      <form
        onSubmit={submit}
        aria-busy={composerBusy}
        className="bots-composer ph-no-capture flex shrink-0 flex-col gap-2 px-4 pb-4 pt-2 sm:px-5 lg:px-6"
      >
        <div className="mx-auto flex w-full max-w-chat flex-col gap-2">
          {deliveryError && (
            <div className="rounded-md bg-muted">
              <InlineError role="alert" message={deliveryError} />
            </div>
          )}
          {completionError && (
            <div className="flex flex-wrap items-center gap-2 rounded-md bg-muted p-2">
              <InlineError role="alert" message={completionError} />
              {completion.disconnected && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={completion.reconnect}
                >
                  {t("reconnect_reply")}
                </Button>
              )}
            </div>
          )}
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor="bot-message" className="sr-only">
                {t("message_bot", { name: bot.name })}
              </FieldLabel>
              <InputGroup
                variant="plain"
                className="bots-composer-surface items-end overflow-hidden rounded-xl motion-reduce:transition-none"
              >
                <InputGroupTextarea
                  ref={composerInput}
                  id="bot-message"
                  autoFocus
                  rows={1}
                  aria-describedby="bot-send-hint"
                  className="min-h-11 flex-1 px-3 py-2.5 text-sm leading-6"
                  placeholder={t("message_bot", { name: bot.name })}
                  value={draft.text}
                  disabled={composerBusy || !connection.enabled}
                  maxLength={4000}
                  maxHeight={160}
                  onChange={(event) => {
                    const text = event.target.value;
                    onDraftChange({
                      text,
                      requestId:
                        text.trim() === draft.text.trim()
                          ? draft.requestId
                          : undefined,
                    });
                  }}
                  onKeyDown={(event) => {
                    if (
                      event.key === "Enter" &&
                      !event.shiftKey &&
                      !event.nativeEvent.isComposing &&
                      event.nativeEvent.keyCode !== 229
                    ) {
                      event.preventDefault();
                      void submit();
                    }
                  }}
                />
                <InputGroupAddon align="inline-end" className="self-end p-1.5">
                  {draft.text.length >= 3600 && (
                    <span
                      className="px-1 text-xs tabular-nums text-muted-foreground"
                      aria-live="polite"
                    >
                      {t("character_count", {
                        used: draft.text.length.toLocaleString(i18n.language),
                        limit: (4000).toLocaleString(i18n.language),
                      })}
                    </span>
                  )}
                  {completion.active ? (
                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <Button
                            type="button"
                            size="icon-sm"
                            className="rounded-lg shadow-none"
                            disabled={completion.stopping}
                            aria-label={t("stop_reply")}
                            onClick={() => void completion.stop()}
                          >
                            {completion.stopping ? (
                              <Loader2
                                aria-hidden
                                className="animate-spin motion-reduce:animate-none"
                              />
                            ) : (
                              <Square
                                aria-hidden
                                className="size-3.5 fill-current"
                              />
                            )}
                          </Button>
                        }
                      />
                      <TooltipContent>{t("stop_reply")}</TooltipContent>
                    </Tooltip>
                  ) : (
                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <Button
                            type="submit"
                            size="icon-sm"
                            className="rounded-lg shadow-none"
                            disabled={!canSend}
                            aria-label={t(composerBusy ? "sending" : "send")}
                          >
                            {composerBusy ? (
                              <Loader2
                                aria-hidden
                                className="animate-spin motion-reduce:animate-none"
                              />
                            ) : (
                              <ArrowUp aria-hidden />
                            )}
                          </Button>
                        }
                      />
                      <TooltipContent>
                        {t("send")} <Kbd>Enter</Kbd>
                      </TooltipContent>
                    </Tooltip>
                  )}
                </InputGroupAddon>
              </InputGroup>
            </Field>
          </FieldGroup>
          <p role="status" className="sr-only" aria-live="polite">
            {composerBusy ? t("sending") : t("send_to_bot")}
          </p>
          <p id="bot-send-hint" className="sr-only">
            {t("completion_send_hint")}
          </p>
        </div>
      </form>
    </>
  );
}
