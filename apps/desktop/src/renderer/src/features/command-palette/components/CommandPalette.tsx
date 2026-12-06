import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { useTranslation } from 'react-i18next';
import { useQueryClient } from '@tanstack/react-query';
import { useNavigate, useRouter } from '@tanstack/react-router';
import {
  ArrowRight,
  Command as CommandIcon,
  FileCode2,
  Hash,
  History,
  MessageCircleMore,
  Search,
  Terminal,
  Navigation,
  PanelsTopLeft,
} from 'lucide-react';
import {
  Dialog,
  DialogContent,
  DialogTitle,
  DialogDescription,
} from '@/ui/dialog';
import {
  Command,
  CommandInput,
  CommandList,
  CommandGroup,
  CommandItem,
  CommandEmpty,
  CommandShortcut,
} from '@/ui/command';
import { Button } from '@/ui/button';
import { Badge } from '@/ui/badge';
import { Separator } from '@/ui/separator';
import {
  getAllCommands,
  scoreCommand,
  subscribeCommands,
  type CommandDef,
} from '../lib/command-registry';
import {
  COMMAND_PALETTE_OPEN_EVENT,
  type CommandPaletteOpenRequest,
  requestCommandPaletteOpen as requestPaletteOpen,
} from '../lib/palette-events';
import {
  parseFileQuery,
  parsePaletteQuery,
  searchPaletteChats,
  searchPaletteFiles,
} from '../lib/palette-search';
import { ChatSwitcherController, chatNumbers, digitOf } from '../lib/chat-switch';
import { mergeChatSearchResults } from '../lib/indexed-chat-search';
import { useIndexedChatSearch } from '../hooks/use-indexed-chat-search';
import { PaletteChatItem, chatItemValue } from './PaletteChatItem';
import {
  claimShortcutAction,
  shortcutsManager,
  formatBinding,
  PRIMARY_MODIFIER,
  type ActionId,
  type KeyBinding,
} from '@/features/settings/lib/shortcuts-store';
import {
  knownChatEntries,
  recentChatEntries,
  type ChatEntry,
} from '@/features/chat/lib/chat-entries';
import { useWorkspacePathIndex } from '@/features/chat/hooks/use-workspace-path-index';
import { useActiveChatStore } from '@/state/active-chat-store';
import { getActivePaneId, openFileInFilesPane } from '@/chat-dock/dock-actions';
import {
  getActiveCodeEditor,
  revealEditorLine,
} from '@/features/files/lib/editor-actions';
import { notify } from '@/features/notifications/notification-toast';

// Keep the existing no-argument callback safe when used directly as onClick.
export function requestCommandPaletteOpen(): void {
  requestPaletteOpen();
}

// The palette's shortcuts, each with the query it opens on.
const PALETTE_SHORTCUTS: ReadonlyArray<readonly [ActionId, string]> = [
  ['palette.open', ''],
  ['palette.files', '/'],
  ['palette.commands', '>'],
];

const LABEL_KEYS: Record<string, string> = {
  'nav.settings': 'command_go_settings',
  'nav.marketplace': 'command_go_marketplace',
  'nav.developer': 'command_go_developer',
  'nav.workspaces': 'command_switch_workspace',
  'view.toggleSidebar': 'command_toggle_sidebar',
  'terminal.toggle': 'command_terminal_toggle',
  'terminal.new': 'command_terminal_new',
  'terminal.clear': 'command_terminal_clear',
  'terminal.find': 'command_terminal_find',
  'terminal.copy': 'command_terminal_copy_selection',
  'terminal.paste': 'command_terminal_paste',
  'terminal.selectAll': 'command_terminal_select_all',
  'terminal.restart': 'command_terminal_restart',
  'terminal.kill': 'command_terminal_kill',
  'help.reload': 'command_reload_window',
  'view.toggleSidePanel': 'command_toggle_side_panel',
  'view.toggleFiles': 'command_toggle_files',
  'view.toggleSourceControl': 'command_toggle_source_control',
  'view.toggleBrowser': 'command_toggle_browser',
  'view.togglePlan': 'command_toggle_plan',
  'view.toggleArtifacts': 'command_toggle_artifacts',
  'view.toggleTodos': 'command_toggle_todos',
  'view.toggleMemory': 'command_toggle_memory',
  'view.toggleTasks': 'command_toggle_tasks',
};
const GROUP_ICONS = {
  Terminal,
  Navigation,
  View: PanelsTopLeft,
  Editor: FileCode2,
};
const HISTORY_KEY = 'cairnly:renderer:command-history:v1';
/** Quick Access leads with a few chats; the chats mode lists them all. */
const QUICK_ACCESS_CHATS = 5;
const CHAT_ROUTE_ID = '/_app/workspace/$workspaceId/chat/$chatId';

function recentItems(key: string): string[] {
  try {
    const value = JSON.parse(localStorage.getItem(key) ?? '[]');
    return Array.isArray(value)
      ? value
          .filter((entry): entry is string => typeof entry === 'string')
          .slice(0, 30)
      : [];
  } catch {
    return [];
  }
}
function remember(key: string, id: string): void {
  try {
    localStorage.setItem(
      key,
      JSON.stringify(
        [id, ...recentItems(key).filter((entry) => entry !== id)].slice(0, 30),
      ),
    );
  } catch {
    /* UI history is optional. */
  }
}

type RouterLike = {
  state: { matches: ReadonlyArray<{ routeId: string; params: unknown }> };
};

/** The chat the route is showing, if any. */
function routeChat(router: RouterLike): { workspaceId: string; chatId: string } | null {
  const match = router.state.matches.find((entry) => entry.routeId === CHAT_ROUTE_ID);
  const params = match?.params as { workspaceId?: string; chatId?: string } | undefined;
  return params?.workspaceId && params.chatId
    ? { workspaceId: params.workspaceId, chatId: params.chatId }
    : null;
}

/**
 * Not while a shortcut is being recorded (the keys belong to the recorder),
 * nor over an open modal, which navigating would strand. In-pane sheets such
 * as a pending approval don't count: leaving that chat is the point.
 */
function canStartChatSwitch(event: { target?: EventTarget | null }): boolean {
  const target = event.target;
  if (target instanceof Element && target.closest('[data-shortcut-capture]')) return false;
  return !document.querySelector(
    '[role="dialog"][data-open], [role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"]',
  );
}

function modifierLabel(binding: KeyBinding): string {
  const isMac = navigator.platform.toLowerCase().includes('mac');
  if (binding.ctrl) return isMac ? '⌃' : 'Ctrl';
  if (binding.meta) return isMac ? '⌘' : 'Win';
  return isMac ? '⌥' : 'Alt';
}

/**
 * The modifier a chat's number key goes with, as `aria-keyshortcuts` spells
 * it: ⌘ (Ctrl elsewhere) in the palette, the held key during a switch.
 */
const PALETTE_NUMBER_MODIFIER = PRIMARY_MODIFIER.meta ? 'Meta' : 'Control';
function heldNumberModifier(binding: KeyBinding): string {
  if (binding.ctrl) return 'Control';
  if (binding.meta) return 'Meta';
  return 'Alt';
}
/** "⌘1–9" (or "Ctrl+1–9"): the palette's number keys, for its hint. */
const PALETTE_NUMBER_KEYS = `${formatBinding({ key: '', ...PRIMARY_MODIFIER })}1–9`;

function isPrimaryDigit(event: { metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean }): boolean {
  if (event.altKey || event.shiftKey) return false;
  return PRIMARY_MODIFIER.meta ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
}

/**
 * One palette for everything: Quick Access (⌘K) leads with recent chats,
 * then commands and files; `@` lists chats, `>` commands, `/` files (⌘P) and
 * `:` a line. Chats carry numbers where rows have icons: ⌘1–9 opens one.
 * Ctrl+Tab opens the palette on just the recent chats for a held switch
 * (see lib/chat-switch.ts): no search, since Ctrl is down; Tab walks the
 * list, a digit jumps, and letting go opens the highlighted chat.
 */
export function CommandPalette() {
  const { t } = useTranslation('chat');
  const navigate = useNavigate();
  const router = useRouter();
  const queryClient = useQueryClient();
  const commands = useSyncExternalStore(subscribeCommands, getAllCommands);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [workspaceId, setWorkspaceId] = useState<string | null>(null);
  const [history, setHistory] = useState<string[]>([]);
  const [chats, setChats] = useState<ChatEntry[]>([]);
  const pane = useRef<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const previousFocus = useRef<HTMLElement | null>(null);
  // Opening a chat moves focus to that chat; there is nothing to hand back.
  const restoreFocus = useRef(true);
  const afterClose = useRef<(() => void) | null>(null);
  const content = useRef<HTMLDivElement>(null);
  const untitled = t('new_chat_title');
  const live = useRef({ navigate, router, queryClient, untitled });
  useEffect(() => {
    live.current = { navigate, router, queryClient, untitled };
  }, [navigate, router, queryClient, untitled]);

  const goToChat = useCallback((chat: ChatEntry) => {
    restoreFocus.current = false;
    void live.current.navigate({
      to: '/workspace/$workspaceId/chat/$chatId',
      params: { workspaceId: chat.workspaceId, chatId: chat.chatId },
    });
  }, []);

  const switcher = useMemo(
    () =>
      new ChatSwitcherController({
        binding: () => shortcutsManager.get('chat.switch'),
        rows: () => {
          const { queryClient: client, router: current, untitled: fallback } = live.current;
          return recentChatEntries(client, routeChat(current), fallback);
        },
        open: goToChat,
        canStart: canStartChatSwitch,
        onStart: () => {
          previousFocus.current =
            document.activeElement instanceof HTMLElement
              ? document.activeElement
              : null;
          restoreFocus.current = true;
        },
      }),
    [goToChat],
  );
  const session = useSyncExternalStore(
    switcher.subscribe,
    switcher.getSnapshot,
    switcher.getSnapshot,
  );
  // A held switch shows the palette once it outlasts a tap.
  const switching = session?.visible ? session : null;

  const parsed = parsePaletteQuery(query);
  const indexedChats = useIndexedChatSearch(open && (parsed.mode === 'all' || parsed.mode === 'chats'), parsed.search);
  const fileQuery = parseFileQuery(parsed.search);
  const fileIndex = useWorkspacePathIndex(
    open && (parsed.mode === 'all' || parsed.mode === 'files')
      ? workspaceId
      : null,
  );

  const show = useCallback((value = '') => {
    if (!open) {
      previousFocus.current =
        document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null;
    }
    restoreFocus.current = true;
    pane.current = getActivePaneId();
    setWorkspaceId(useActiveChatStore.getState().workspaceId);
    setHistory(recentItems(HISTORY_KEY));
    const { queryClient: client, router: current, untitled: fallback } = live.current;
    setChats(knownChatEntries(client, routeChat(current), fallback));
    setQuery(value);
    setOpen(true);
  }, [open]);

  useEffect(() => {
    // Its shortcut on the palette's own query closes it; any other opens it there.
    const toggleTo = (value: string) => {
      if (open && value === '') setOpen(false);
      else show(value);
    };
    const onRequest = (event: Event) => {
      const { query = '', toggle = false } = (event as CustomEvent<CommandPaletteOpenRequest>).detail ?? {};
      if (toggle) toggleTo(query);
      else show(query);
    };
    const onKey = (event: KeyboardEvent) => {
      // A held chat switch owns the keyboard until Ctrl comes up.
      if (event.isComposing || switcher.getSnapshot()) return;
      const match = PALETTE_SHORTCUTS.find(([action]) => shortcutsManager.matches(action, event));
      if (!match) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (claimShortcutAction(match[0])) toggleTo(match[1]);
    };
    window.addEventListener(COMMAND_PALETTE_OPEN_EVENT, onRequest);
    // Capture before Monaco's own multi-key chords or terminal key handlers.
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener(COMMAND_PALETTE_OPEN_EVENT, onRequest);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [show, open, switcher]);

  useEffect(() => {
    // Capture as well, so a terminal, editor or composer never sees Ctrl+Tab.
    window.addEventListener('keydown', switcher.handleKeyDown, true);
    window.addEventListener('keyup', switcher.handleKeyUp, true);
    window.addEventListener('blur', switcher.handleBlur);
    return () => {
      window.removeEventListener('keydown', switcher.handleKeyDown, true);
      window.removeEventListener('keyup', switcher.handleKeyUp, true);
      window.removeEventListener('blur', switcher.handleBlur);
      switcher.cancel();
    };
  }, [switcher]);

  // The switch steps with the keyboard, so keep its pick in view.
  const switchIndex = switching?.index;
  useEffect(() => {
    if (switchIndex === undefined) return undefined;
    const frame = requestAnimationFrame(() => {
      document
        .querySelector('[cmdk-list] [cmdk-item][data-selected="true"]')
        ?.scrollIntoView({ block: 'nearest' });
    });
    return () => cancelAnimationFrame(frame);
  }, [switchIndex]);

  const filtered = useMemo(() => {
    if (!open || (parsed.mode !== 'all' && parsed.mode !== 'commands')) return [];
    return commands
      .filter((command) => !command.when || command.when())
      .map((command) => {
        const label = LABEL_KEYS[command.id]
          ? t(LABEL_KEYS[command.id])
          : t(`palette_command_${command.id.replaceAll('.', '_')}`, {
              defaultValue: command.label,
            });
        const localized = {
          ...command,
          label,
          shortcut: command.shortcutAction
            ? formatBinding(shortcutsManager.get(command.shortcutAction))
            : command.shortcut,
          description: command.description
            ? t(`palette_description_${command.id.replaceAll('.', '_')}`, {
                defaultValue: command.description,
              })
            : undefined,
          keywords: `${command.keywords ?? ''} ${command.label}`,
        };
        return {
          command: localized,
          score: scoreCommand(parsed.search, localized),
        };
      })
      .filter(({ score }) => score > 0)
      .sort((a, b) => {
        if (parsed.search) return b.score - a.score;
        const rank = (id: string) =>
          history.includes(id) ? history.indexOf(id) : 100;
        return rank(a.command.id) - rank(b.command.id);
      })
      .map(({ command }) => command);
  }, [commands, history, open, parsed.mode, parsed.search, t]);

  const chatResults = useMemo(() => {
    if (!open) return [];
    if (parsed.mode !== 'all' && parsed.mode !== 'chats') return [];
    const limit = parsed.mode === 'chats' ? 50 : QUICK_ACCESS_CHATS;
    const titles = searchPaletteChats(chats, parsed.search, 50);
    const merged = mergeChatSearchResults(titles, indexedChats.hits, indexedChats.labels,
      routeChat(router), untitled, 100);
    return (parsed.mode === 'all' ? merged.filter(chat => !chat.current) : merged).slice(0, limit);
  }, [chats, open, parsed.mode, parsed.search, indexedChats.hits, indexedChats.labels, router, untitled]);

  const resultNumbers = chatNumbers(chatResults);

  const files = useMemo(
    () =>
      searchPaletteFiles(
        fileIndex.data?.paths ?? [],
        fileQuery.search,
        recentItems(`cairnly:renderer:recent-files:${workspaceId}`),
        parsed.mode === 'all' ? 12 : 40,
      ),
    [fileIndex.data, fileQuery.search, parsed.mode, workspaceId],
  );

  const closeAndRun = (action: () => void) => {
    afterClose.current = action;
    setOpen(false);
  };
  const execute = (command: CommandDef) => {
    remember(HISTORY_KEY, command.id);
    closeAndRun(() => {
      Promise.resolve()
        .then(() => command.run({ closePalette: () => setOpen(false) }))
        .catch((error) =>
          notify.danger(error instanceof Error ? error.message : String(error)),
        );
    });
  };
  const selectChat = (chat: ChatEntry) => {
    restoreFocus.current = false;
    closeAndRun(() => goToChat(chat));
  };
  const openFile = (path: string) =>
    closeAndRun(() => {
      if (
        !openFileInFilesPane(
          pane.current,
          path,
          fileQuery.line
            ? { line: fileQuery.line, column: fileQuery.column }
            : undefined,
        )
      ) {
        notify.danger(t('palette_need_conversation'));
        return;
      }
      remember(`cairnly:renderer:recent-files:${workspaceId}`, path);
    });
  const setMode = (prefix: string) => {
    setQuery(prefix);
    input.current?.focus();
  };
  const visibleCommands =
    parsed.mode === 'all'
      ? filtered.slice(0, parsed.search ? 10 : 7)
      : filtered;
  const groups = new Map<string, CommandDef[]>();
  for (const command of visibleCommands) {
    const group =
      !parsed.search && history.includes(command.id)
        ? 'Recently used'
        : command.group;
    groups.set(group, [...(groups.get(group) ?? []), command]);
  }
  const activeEditor = getActiveCodeEditor();
  const lineAvailable =
    activeEditor && (!workspaceId || activeEditor.workspaceId === workspaceId);
  // During a held switch the pick is the switch's: cmdk shows it and reports
  // pointer hovers back. There is no input then — nothing can be typed with
  // Ctrl held — and none is wanted: a search change, even the input
  // mounting, would make cmdk jump its pick to the first row, the chat on
  // screen.
  const switchNumbers = switching ? chatNumbers(switching.rows) : [];
  const heldModifier = heldNumberModifier(shortcutsManager.get('chat.switch'));
  const numberShortcut = (modifier: string, number: number | null | undefined) =>
    number ? `${modifier}+${number}` : undefined;
  const switchSelection = switching
    ? {
        value: chatItemValue(switching.rows[switching.index]!),
        onValueChange: (value: string) => {
          const index = switching.rows.findIndex((chat) => chatItemValue(chat) === value);
          if (index >= 0) switcher.highlight(index);
        },
      }
    : {};

  return (
    <Dialog
      open={open || switching !== null}
      onOpenChange={(next) => {
        if (next) return;
        if (switcher.getSnapshot()) switcher.cancel();
        setOpen(false);
      }}
    >
      <DialogContent
        ref={content}
        showCloseButton={!switching}
        className="top-[18%] max-w-2xl translate-y-0 gap-0 overflow-hidden p-0 outline-hidden"
        onOpenAutoFocus={(event) => {
          if (!switching) return;
          // Nothing to type into; keep focus on the palette itself.
          event.preventDefault();
          content.current?.focus();
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          if (restoreFocus.current) previousFocus.current?.focus();
          const action = afterClose.current;
          afterClose.current = null;
          if (action) queueMicrotask(action);
        }}
      >
        <DialogTitle className="sr-only">{t('command_palette')}</DialogTitle>
        <DialogDescription className="sr-only">
          {t('palette_description')}
        </DialogDescription>
        <Command
          shouldFilter={false}
          loop
          label={t('palette_label')}
          {...switchSelection}
          onKeyDown={(event) => {
            if (switching || !isPrimaryDigit(event)) return;
            const number = digitOf(event);
            const index = number === null ? -1 : resultNumbers.indexOf(number);
            if (index < 0) return;
            event.preventDefault();
            selectChat(chatResults[index]!);
          }}
        >
          {!switching && (
            <>
              <div className="flex items-center gap-2 px-3 pb-1 pt-3 pr-10">
                <Badge variant="secondary">
                  {t(
                    parsed.mode === 'chats'
                      ? 'palette_chats'
                      : parsed.mode === 'commands'
                        ? 'palette_commands'
                        : parsed.mode === 'files'
                          ? 'palette_quick_open'
                          : parsed.mode === 'line'
                            ? 'palette_go_to_line'
                            : 'palette_quick_access',
                  )}
                </Badge>
                {parsed.mode !== 'chats' && (
                  <span className="truncate text-xs text-muted-foreground">
                    {fileIndex.data?.root.split(/[\\/]/).at(-1) ??
                      (workspaceId ? t('palette_workspace') : 'Cairnly')}
                  </span>
                )}
              </div>
              <CommandInput
                ref={input}
                autoFocus
                value={query}
                onValueChange={setQuery}
                placeholder={t('palette_placeholder')}
                className="h-12"
              />
            </>
          )}
          <CommandList className="max-h-[min(50vh,420px)] min-h-32 p-1">
            {switching ? (
              <CommandGroup heading={t('palette_recent_chats')}>
                {switching.rows.map((chat, index) => (
                  <PaletteChatItem
                    key={chatItemValue(chat)}
                    chat={chat}
                    number={switchNumbers[index] ?? null}
                    keyShortcut={numberShortcut(heldModifier, switchNumbers[index])}
                    onSelect={() => switcher.pick(index)}
                  />
                ))}
              </CommandGroup>
            ) : (
              <>
                <CommandEmpty>
                  {t(
                    fileIndex.isFetching ? 'palette_indexing' : 'palette_no_match',
                  )}
                </CommandEmpty>
                {parsed.mode === 'line' && (
                  <CommandGroup
                    heading={
                      lineAvailable ? activeEditor.path : t('palette_open_code')
                    }
                  >
                    {lineAvailable && parsed.line && (
                      <CommandItem
                        value="go-to-line"
                        onSelect={() =>
                          closeAndRun(() =>
                            revealEditorLine(parsed.line!, parsed.column),
                          )
                        }
                      >
                        <Hash />
                        <span>
                          {t('palette_line_target', {
                            line: parsed.line,
                            column: parsed.column,
                          })}
                        </span>
                        <CommandShortcut>↵</CommandShortcut>
                      </CommandItem>
                    )}
                  </CommandGroup>
                )}
                {chatResults.length > 0 && (
                  <CommandGroup
                    heading={t(
                      parsed.mode === 'chats' || parsed.search
                        ? 'palette_chats'
                        : 'palette_recent_chats',
                    )}
                  >
                    {chatResults.map((chat, index) => (
                      <PaletteChatItem
                        key={chatItemValue(chat)}
                        chat={chat}
                        number={resultNumbers[index] ?? null}
                        keyShortcut={numberShortcut(PALETTE_NUMBER_MODIFIER, resultNumbers[index])}
                        onSelect={() => selectChat(chat)}
                      />
                    ))}
                  </CommandGroup>
                )}
                {[...groups].map(([group, items]) => (
                  <CommandGroup
                    key={group}
                    heading={t(`palette_group_${group.replaceAll(' ', '_')}`, {
                      defaultValue: group,
                    })}
                  >
                    {items.map((command) => {
                      const Icon =
                        command.icon ??
                        (group === 'Recently used'
                          ? History
                          : (GROUP_ICONS[group as keyof typeof GROUP_ICONS] ??
                            CommandIcon));
                      return (
                        <CommandItem
                          key={command.id}
                          value={command.id}
                          onSelect={() => execute(command)}
                          className="gap-3 px-3 py-2"
                        >
                          <Icon />
                          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                            <span className="truncate">{command.label}</span>
                            {command.description && (
                              <span className="truncate text-xs text-muted-foreground">
                                {command.description}
                              </span>
                            )}
                          </div>
                          {command.shortcut && (
                            <CommandShortcut>{command.shortcut}</CommandShortcut>
                          )}
                        </CommandItem>
                      );
                    })}
                  </CommandGroup>
                ))}
                {(parsed.mode === 'all' || parsed.mode === 'files') &&
                  files.length > 0 && (
                    <CommandGroup heading={t('palette_workspace_files')}>
                      {files.map((path) => (
                        <CommandItem
                          key={path}
                          value={`file:${path}`}
                          onSelect={() => openFile(path)}
                          className="gap-3 px-3 py-2"
                        >
                          <FileCode2 />
                          <div className="flex min-w-0 flex-1 items-baseline gap-3">
                            <span className="shrink-0">
                              {path.split('/').at(-1)}
                            </span>
                            <span className="truncate text-xs text-muted-foreground">
                              {path.includes('/')
                                ? path.slice(0, path.lastIndexOf('/'))
                                : ''}
                            </span>
                          </div>
                          {fileQuery.line && (
                            <CommandShortcut>:{fileQuery.line}</CommandShortcut>
                          )}
                        </CommandItem>
                      ))}
                    </CommandGroup>
                  )}
                {fileIndex.isError && (
                  <div
                    className="flex items-center gap-2 px-3 py-2 text-xs text-muted-foreground"
                    role="status"
                  >
                    <span>
                      {t('palette_unavailable', { error: fileIndex.error.message })}
                    </span>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => void fileIndex.refetch()}
                    >
                      {t('retry')}
                    </Button>
                  </div>
                )}
                {fileIndex.data?.truncated && (
                  <p className="px-3 py-2 text-xs text-muted-foreground">
                    {t('palette_truncated')}
                  </p>
                )}
              </>
            )}
          </CommandList>
          <Separator />
          <div className="flex items-center gap-1 px-2 py-1.5">
            {!switching && (
              <>
                <Button size="sm" variant="ghost" onClick={() => setMode('@')}>
                  <MessageCircleMore data-icon="inline-start" /> {t('palette_chats')}
                </Button>
                <Button size="sm" variant="ghost" onClick={() => setMode('>')}>
                  <CommandIcon data-icon="inline-start" /> {t('palette_commands')}
                </Button>
                <Button size="sm" variant="ghost" onClick={() => setMode('/')}>
                  <Search data-icon="inline-start" /> {t('palette_files')}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => setMode(':')}
                  disabled={!lineAvailable}
                >
                  <Hash data-icon="inline-start" /> {t('palette_line')}
                </Button>
              </>
            )}
            <span className="ml-auto flex h-8 items-center gap-2 pr-2 text-xs text-muted-foreground">
              <ArrowRight className="size-3" />
              {switching
                ? t('chat_switcher_hint', {
                    modifier: modifierLabel(shortcutsManager.get('chat.switch')),
                  })
                : resultNumbers.some((number) => number !== null)
                  ? t('palette_keyboard_hint_chats', { keys: PALETTE_NUMBER_KEYS })
                  : t('palette_keyboard_hint')}
            </span>
          </div>
        </Command>
        {switching && (
          <div aria-live="polite" className="sr-only">
            {switching.rows[switching.index]?.title}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
