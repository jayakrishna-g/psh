import { browserCommandForInput } from '@shared/browser-commands';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import log from 'electron-log/renderer';
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  ClockIcon,
  DownloadIcon,
  ExternalLinkIcon,
  HouseIcon,
  InfoIcon,
  MinusIcon,
  PlusIcon,
  RotateCwIcon,
  SearchIcon,
  Settings2Icon,
  SparklesIcon,
  StarIcon,
  XIcon,
} from 'lucide-react';
import { Button } from '@/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/ui/dropdown-menu';
import { getElectronAPI } from '@/lib/rpc';
import { useIsChatStreaming } from '@/features/chat/hooks/use-stream-state';
import type {
  BrowserChromeCommand,
  ChatBrowserSurface,
} from '@shared/browser-surface-types';
import {
  DEFAULT_BROWSER_ZOOM,
  steppedBrowserZoom,
} from '@shared/browser-surface-types';
import { DEFAULT_BROWSER_URL, isBrowserNewTab } from '@shared/browser-url';
import type {
  BrowserBookmark,
  BrowserSearchEngine,
} from '@shared/browser-library-types';
import {
  NativeSurfaceAnchor,
  type NativeSurfaceBounds,
} from './NativeSurfaceAnchor';
import { CookieImportBanner } from './CookieImportBanner';
import { BrowserOmnibar } from './BrowserOmnibar';
import { BrowserNewTab, siteName } from './BrowserNewTab';
import { BrowserLibraryPanel } from './BrowserLibraryPanel';
import { useBrowserLibrary } from '../lib/use-browser-library';
import {
  ensureBrowserWebview,
  focusBrowserWebview,
  isWebviewBrowserMode,
  parkBrowserWebview,
  presentBrowserWebview,
} from '../lib/browser-webview-host';
import { BrowserImportDialog } from './BrowserImportDialog';
import './browser.css';

type BrowserPanelProps = {
  browserId: string;
  surfaceId: string;
  paneId: string;
  workspaceId: string;
  chatId: string;
  initialUrl?: string;
  surfaceVisible?: boolean;
  layoutRevision?: number;
  onUrlChange?: (url: string) => void;
  onTitleChange?: (title: string) => void;
  onFaviconChange?: (faviconUrl: string | null) => void;
  onLoadingChange?: (loading: boolean) => void;
};
type BookmarkDraft = { id?: string; url: string; title: string };
function ToolbarButton({
  label,
  children,
  ...props
}: React.ComponentProps<typeof Button> & { label: string }) {
  return (
    <Button
      variant="ghost"
      size="icon"
      className="h-8 w-8 shrink-0"
      aria-label={label}
      title={label}
      {...props}
    >
      {children}
    </Button>
  );
}
function BookmarkEditor({
  draft,
  pending,
  onClose,
  onSave,
  onRemove,
}: {
  draft: BookmarkDraft;
  pending: boolean;
  onClose: () => void;
  onSave: (draft: BookmarkDraft) => Promise<unknown>;
  onRemove: () => Promise<unknown>;
}) {
  const { t } = useTranslation('chat');
  const [title, setTitle] = useState(draft.title);
  const [url, setUrl] = useState(draft.url);
  const [error, setError] = useState<string | null>(null);
  const save = async () => {
    try {
      await onSave({ ...draft, title, url });
      onClose();
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
    }
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent className="max-w-sm transition-none">
        <DialogHeader>
          <DialogTitle>
            {draft.id ? t('browser_edit_bookmark') : t('browser_save_bookmark')}
          </DialogTitle>
          <DialogDescription>
            {t('browser_bookmark_description')}
          </DialogDescription>
        </DialogHeader>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
          className="space-y-3"
        >
          <label className="block text-xs font-medium">
            {t('browser_name')}
            <input
              aria-label={t('browser_bookmark_name')}
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              className="mt-1 block w-full rounded-md border border-input bg-background px-3 py-2 text-sm outline-hidden focus:ring-2 focus:ring-ring"
            />
          </label>
          <label className="block text-xs font-medium">
            {t('browser_address')}
            <input
              aria-label={t('browser_bookmark_address')}
              value={url}
              onChange={(event) => setUrl(event.target.value)}
              className="mt-1 block w-full rounded-md border border-input bg-background px-3 py-2 text-sm outline-hidden focus:ring-2 focus:ring-ring"
            />
          </label>
          {error && (
            <p role="alert" className="text-xs text-destructive">
              {error}
            </p>
          )}
          <div className="flex items-center justify-end gap-2">
            {draft.id && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={pending}
                onClick={() => {
                  void onRemove()
                    .then(onClose)
                    .catch((error) => setError(String(error)));
                }}
              >
                {t('browser_remove')}
              </Button>
            )}
            <Button type="button" variant="ghost" size="sm" onClick={onClose}>
              {t('browser_cancel')}
            </Button>
            <Button
              data-save-bookmark
              type="submit"
              size="sm"
              disabled={pending || !url.trim()}
            >
              {t('browser_save_bookmark')}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function BrowserPanel({
  browserId,
  surfaceId,
  paneId,
  workspaceId,
  chatId,
  initialUrl,
  surfaceVisible = true,
  layoutRevision = 0,
  onUrlChange,
  onTitleChange,
  onFaviconChange,
  onLoadingChange,
}: BrowserPanelProps) {
  const { t } = useTranslation('chat');
  const translation = useRef(t);
  translation.current = t;
  const { library, updateLibrary, libraryError, libraryPending, retryLibrary } =
    useBrowserLibrary();
  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const findInputRef = useRef<HTMLInputElement>(null);
  const startupUrl = useRef(initialUrl || DEFAULT_BROWSER_URL).current;
  const [rendererInstanceId] = useState(() => crypto.randomUUID());
  const [webviewMode] = useState(isWebviewBrowserMode);
  const [mountRegistered, setMountRegistered] = useState(false);
  const [browserState, setBrowserState] = useState<ChatBrowserSurface>(() => ({
    browserId,
    surfaceId,
    paneId,
    workspaceId,
    chatId,
    url: startupUrl,
    loadingState: 'idle',
    canGoBack: false,
    canGoForward: false,
    error: null,
  }));
  const [localError, setLocalError] = useState<string | null>(null);
  const [suggestionsOpen, setSuggestionsOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [bookmarksOpen, setBookmarksOpen] = useState(false);
  const [importKind, setImportKind] = useState<
    'bookmarks' | 'history' | 'all' | null
  >(null);
  const [libraryView, setLibraryView] = useState<
    'bookmarks' | 'history' | null
  >(null);
  const [bookmarkDraft, setBookmarkDraft] = useState<BookmarkDraft | null>(
    null,
  );
  const [findOpen, setFindOpen] = useState(false);
  const [findText, setFindText] = useState('');
  const [placeholderImage, setPlaceholderImage] = useState<string | null>(null);
  const boundsSequence = useRef(0);
  const pendingPageFocus = useRef(false);
  const screenshotSequence = useRef(0);
  const pageGeneration = useRef(0);
  const captureInFlight = useRef(false);
  const alive = useRef(false);
  const callbacks = useRef({
    onUrlChange,
    onTitleChange,
    onFaviconChange,
    onLoadingChange,
  });
  callbacks.current = {
    onUrlChange,
    onTitleChange,
    onFaviconChange,
    onLoadingChange,
  };
  const committedUrl = browserState.url || DEFAULT_BROWSER_URL;
  const newTab = isBrowserNewTab(committedUrl);
  const displayError = localError ?? browserState.error;
  const zoomFactor = browserState.zoomFactor ?? DEFAULT_BROWSER_ZOOM;
  const findMatches = browserState.findMatches;
  const bookmark = library.bookmarks.find(
    (entry) => entry.url === committedUrl,
  );
  // What the panel draws in place of the page. Only these hide a `<webview>`:
  // the menus and dialogs below cover it by stacking, as any overlay would.
  const pageReplaced = Boolean(libraryView) || newTab || Boolean(displayError);
  const blocked =
    pageReplaced ||
    (!webviewMode &&
      (suggestionsOpen ||
        menuOpen ||
        bookmarksOpen ||
        Boolean(importKind) ||
        Boolean(bookmarkDraft)));
  const isChatStreaming = useIsChatStreaming(workspaceId, chatId);
  const [agentTouchedThisTurn, setAgentTouchedThisTurn] = useState(false);
  useEffect(() => {
    if (browserState.agentBusy) setAgentTouchedThisTurn(true);
  }, [browserState.agentBusy]);
  useEffect(() => {
    if (!isChatStreaming) setAgentTouchedThisTurn(false);
  }, [isChatStreaming]);
  const agentDriving = isChatStreaming && agentTouchedThisTurn;

  const applyState = useCallback(
    (state: ChatBrowserSurface) => {
      if (state.browserId !== browserId) return;
      setBrowserState(state);
      setLocalError(null);
      callbacks.current.onUrlChange?.(state.url);
      callbacks.current.onTitleChange?.(
        isBrowserNewTab(state.url)
          ? translation.current('browser_new_tab')
          : state.title || siteName(state.url),
      );
      callbacks.current.onFaviconChange?.(state.favicon ?? null);
      callbacks.current.onLoadingChange?.(state.loadingState === 'loading');
    },
    [browserId],
  );
  useEffect(() => {
    alive.current = true;
    const api = getElectronAPI();
    if (!api) {
      setLocalError(t('browser_tab_unavailable'));
      return;
    }
    let cancelled = false;
    const unsubscribe = api.onChatBrowserState((state) => {
      if (!cancelled) applyState(state);
    });
    setMountRegistered(false);
    // A webview-hosted tab registers its guest, so main has a page to adopt.
    const webContentsId = webviewMode
      ? ensureBrowserWebview(browserId)
      : Promise.resolve(undefined);
    void webContentsId
      .then((guestId) => api.chatBrowserRegister({
        ...(guestId === undefined ? {} : { webContentsId: guestId }),
        browserId,
        surfaceId,
        paneId,
        workspaceId,
        chatId,
        url: startupUrl,
        rendererInstanceId,
        surfaceVisible,
        backgroundColor: (() => {
          const rgb = getComputedStyle(document.body).backgroundColor.match(
            /\d+/g,
          );
          return rgb && rgb.length >= 3
            ? `#${rgb
                .slice(0, 3)
                .map((part) => Number(part).toString(16).padStart(2, '0'))
                .join('')}`
            : '#ffffff';
        })(),
      }))
      .then((state) => {
        if (!cancelled) {
          applyState(state);
          // Anchor ref/layout callbacks can run before main accepts this mount.
          // Show only after acknowledgement so fresh visible bounds are sent.
          setMountRegistered(true);
        }
      })
      .catch((error) => {
        if (!cancelled)
          setLocalError(error instanceof Error ? error.message : String(error));
      });
    return () => {
      cancelled = true;
      alive.current = false;
      screenshotSequence.current++;
      unsubscribe();
    };
    // Registration grants a mount's presentation permission. Visibility/layout
    // updates have their own sequenced channel and must never re-register it.
  }, [
    applyState,
    browserId,
    chatId,
    paneId,
    rendererInstanceId,
    startupUrl,
    surfaceId,
    webviewMode,
    workspaceId,
  ]);
  useEffect(() => {
    pageGeneration.current++;
    setPlaceholderImage(null);
  }, [committedUrl, browserState.loadingState === 'loading']);

  const focusPage = useCallback(() => {
    if (webviewMode) {
      if (focusBrowserWebview(browserId)) pendingPageFocus.current = false;
      return;
    }
    void getElectronAPI()
      .chatBrowserFocus({ browserId, rendererInstanceId })
      .then((accepted) => {
        if (accepted) pendingPageFocus.current = false;
      })
      .catch(() => {});
  }, [browserId, rendererInstanceId, webviewMode]);
  const handleBounds = useCallback(
    (bounds: NativeSurfaceBounds) => {
      if (webviewMode) {
        if (bounds.visible) presentBrowserWebview(browserId, bounds);
        else parkBrowserWebview(browserId);
      }
      void getElectronAPI()
        .chatBrowserSetBounds({
          browserId,
          rendererInstanceId,
          sequence: ++boundsSequence.current,
          bounds,
        })
        .then(() => {
          if (bounds.visible && pendingPageFocus.current) focusPage();
        })
        .catch((error) =>
          log.warn('[chat-browser] bounds report failed', {
            browserId,
            error: String(error),
          }),
        );
    },
    [browserId, focusPage, rendererInstanceId, webviewMode],
  );
  const handleDetach = useCallback(() => {
    if (webviewMode) parkBrowserWebview(browserId);
    void getElectronAPI()
      .chatBrowserDetach({ browserId, rendererInstanceId })
      .catch(() => {});
  }, [browserId, rendererInstanceId, webviewMode]);
  const capturePlaceholder = useCallback(() => {
    // A webview is never hidden for an overlay, so it needs no stand-in image.
    if (webviewMode || captureInFlight.current || !alive.current) return;
    captureInFlight.current = true;
    const sequence = ++screenshotSequence.current;
    const generation = pageGeneration.current;
    void getElectronAPI()
      .chatBrowserCaptureScreenshot({ browserId })
      .then((result) => {
        if (
          alive.current &&
          sequence === screenshotSequence.current &&
          generation === pageGeneration.current &&
          result?.dataUrl
        )
          setPlaceholderImage(result.dataUrl);
      })
      .catch(() => {})
      .finally(() => {
        captureInFlight.current = false;
      });
  }, [browserId, webviewMode]);
  useEffect(() => {
    if (!surfaceVisible || blocked || browserState.loadingState !== 'idle')
      return;
    const timer = setTimeout(capturePlaceholder, 200);
    return () => clearTimeout(timer);
  }, [
    blocked,
    browserState.loadingState,
    capturePlaceholder,
    committedUrl,
    layoutRevision,
    surfaceVisible,
  ]);

  const navigate = useCallback(
    (url: string) => {
      setLibraryView(null);
      setMenuOpen(false);
      setFindOpen(false);
      setLocalError(null);
      pendingPageFocus.current = true;
      void getElectronAPI()
        .chatBrowserNavigate({ browserId, url })
        .then(focusPage)
        .catch((error) =>
          setLocalError(error instanceof Error ? error.message : String(error)),
        );
    },
    [browserId, focusPage],
  );
  const openNewTab = useCallback(
    (url = DEFAULT_BROWSER_URL) => {
      setMenuOpen(false);
      void getElectronAPI()
        .chatBrowserOpen({ paneId, workspaceId, chatId, url })
        .catch((error) =>
          setLocalError(error instanceof Error ? error.message : String(error)),
        );
    },
    [chatId, paneId, workspaceId],
  );
  const openBookmark = useCallback(
    (entry?: BrowserBookmark) => {
      if (!entry && newTab) return;
      setMenuOpen(false);
      setBookmarkDraft(
        entry ??
          bookmark ?? {
            url: committedUrl,
            title: browserState.title || siteName(committedUrl),
          },
      );
    },
    [bookmark, browserState.title, committedUrl, newTab],
  );
  const openLibrary = useCallback((kind: 'bookmarks' | 'history') => {
    setLibraryView(kind);
    setMenuOpen(false);
    setFindOpen(false);
  }, []);
  const openFind = useCallback(() => {
    if (newTab) return;
    setFindOpen(true);
    setMenuOpen(false);
    requestAnimationFrame(() => findInputRef.current?.focus());
  }, [newTab]);
  const closeFind = useCallback(() => {
    setFindOpen(false);
    setFindText('');
    void getElectronAPI().chatBrowserStopFind({ browserId });
  }, [browserId]);
  const runFind = useCallback(
    (text: string, forward = true, recompute = true) => {
      if (!text.trim()) {
        void getElectronAPI().chatBrowserStopFind({ browserId });
        return;
      }
      void getElectronAPI().chatBrowserFind({
        browserId,
        text,
        forward,
        recompute,
      });
    },
    [browserId],
  );
  const setZoom = useCallback(
    (zoomFactor: number) => {
      void getElectronAPI().chatBrowserSetZoom({ browserId, zoomFactor });
    },
    [browserId],
  );
  const executeCommand = useCallback(
    (command: BrowserChromeCommand) => {
      switch (command) {
        case 'address':
          inputRef.current?.focus();
          inputRef.current?.select();
          break;
        case 'find':
          openFind();
          break;
        case 'bookmark':
          openBookmark();
          break;
        case 'history':
          openLibrary('history');
          break;
        case 'new-tab':
          openNewTab();
          break;
        case 'reload':
          void getElectronAPI().chatBrowserReload(browserId);
          break;
        case 'zoom-in':
          setZoom(steppedBrowserZoom(zoomFactor, 1));
          break;
        case 'zoom-out':
          setZoom(steppedBrowserZoom(zoomFactor, -1));
          break;
        case 'zoom-reset':
          setZoom(DEFAULT_BROWSER_ZOOM);
          break;
        case 'toggle-bookmarks':
          setBookmarksOpen((open) => !open);
          break;
      }
    },
    [
      browserId,
      openBookmark,
      openFind,
      openLibrary,
      openNewTab,
      setZoom,
      zoomFactor,
    ],
  );
  useEffect(
    () =>
      getElectronAPI()?.onChatBrowserCommand((payload) => {
        if (payload.browserId === browserId && surfaceVisible)
          executeCommand(payload.command);
      }),
    [browserId, executeCommand, surfaceVisible],
  );
  useEffect(() => {
    const root = rootRef.current;
    const listener = () => openNewTab();
    root?.addEventListener('browser-new-tab', listener);
    return () => root?.removeEventListener('browser-new-tab', listener);
  }, [openNewTab]);
  useEffect(
    () =>
      getElectronAPI()?.onChatBrowserRequestFind((payload) => {
        if (payload.browserId === browserId && surfaceVisible) openFind();
      }),
    [browserId, openFind, surfaceVisible],
  );
  useEffect(() => {
    if (!surfaceVisible) return;
    const listener = (event: KeyboardEvent) => {
      if (!rootRef.current?.contains(document.activeElement)) return;
      const command = browserCommandForInput(
        {
          type: 'keyDown',
          key: event.key,
          meta: event.metaKey,
          control: event.ctrlKey,
          shift: event.shiftKey,
          alt: event.altKey,
          isComposing: event.isComposing,
        },
        getElectronAPI().platform,
      );
      if (!command) return;
      event.preventDefault();
      executeCommand(command);
    };
    window.addEventListener('keydown', listener);
    return () => window.removeEventListener('keydown', listener);
  }, [executeCommand, surfaceVisible]);

  if (!getElectronAPI())
    return (
      <div
        role="alert"
        className="flex h-full items-center justify-center p-6 text-sm text-muted-foreground"
      >
        {t('browser_tab_unavailable')}
      </div>
    );
  return (
    <div
      ref={rootRef}
      data-browser-panel={browserId}
      className="flex h-full min-h-0 min-w-0 flex-col bg-background"
    >
      <div className="relative z-30 flex min-w-0 items-center gap-0.5 border-b border-border bg-card/50 px-1.5 py-1.5">
        {agentDriving && (
          <div
            role="status"
            className="cairnly-agent-driving pointer-events-none absolute inset-0 z-20 flex items-center justify-center overflow-hidden"
          >
            <span className="cairnly-agent-driving-chip relative z-10 inline-flex items-center gap-2 rounded-full px-3 py-1 text-xs font-medium tracking-tight">
              <SparklesIcon
                className="cairnly-agent-driving-spark h-3.5 w-3.5 shrink-0"
                aria-hidden
              />
              <span className="truncate">{t('browser_agent_controlling')}</span>
            </span>
          </div>
        )}
        <ToolbarButton
          label={t('browser_back')}
          disabled={!browserState.canGoBack}
          onClick={() => {
            setLibraryView(null);
            void getElectronAPI().chatBrowserBack(browserId);
          }}
        >
          <ArrowLeftIcon className="h-3.5 w-3.5" />
        </ToolbarButton>
        <ToolbarButton
          label={t('browser_forward')}
          disabled={!browserState.canGoForward}
          onClick={() => {
            setLibraryView(null);
            void getElectronAPI().chatBrowserForward(browserId);
          }}
        >
          <ArrowRightIcon className="h-3.5 w-3.5" />
        </ToolbarButton>
        <ToolbarButton
          label={
            browserState.loadingState === 'loading'
              ? t('browser_stop')
              : t('browser_reload')
          }
          disabled={newTab}
          onClick={() => {
            void (browserState.loadingState === 'loading'
              ? getElectronAPI().chatBrowserStop(browserId)
              : getElectronAPI().chatBrowserReload(browserId));
          }}
        >
          {browserState.loadingState === 'loading' ? (
            <XIcon className="h-3.5 w-3.5" />
          ) : (
            <RotateCwIcon className="h-3.5 w-3.5" />
          )}
        </ToolbarButton>
        <ToolbarButton
          label={t('browser_home')}
          data-browser-toolbar-optional
          onClick={() => navigate(DEFAULT_BROWSER_URL)}
        >
          <HouseIcon className="h-3.5 w-3.5" />
        </ToolbarButton>
        <BrowserOmnibar
          ref={inputRef}
          url={committedUrl}
          library={library}
          bookmarked={Boolean(bookmark)}
          onNavigate={navigate}
          onBookmark={() => openBookmark()}
          onOpenChange={setSuggestionsOpen}
        />
        <ToolbarButton
          label={t('browser_new_tab')}
          data-browser-toolbar-compact
          onClick={() => openNewTab()}
        >
          <PlusIcon className="h-3.5 w-3.5" />
        </ToolbarButton>
        <DropdownMenu open={bookmarksOpen} onOpenChange={setBookmarksOpen}>
          <DropdownMenuTrigger
            render={
              <Button
                variant="ghost"
                size="icon"
                className="h-8 w-8 shrink-0"
                aria-label={t('browser_bookmarks')}
                title={t('browser_bookmarks')}
                data-browser-toolbar-optional
              />
            }
          >
            <StarIcon className="h-3.5 w-3.5" />
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="end"
            aria-label={t('browser_bookmarks')}
            className="max-h-96 w-64 overflow-y-auto transition-none"
          >
            {library.bookmarks.length === 0 ? (
              <p className="px-2 py-1.5 text-xs text-muted-foreground">
                {t('browser_bookmarks_empty')}
              </p>
            ) : (
              library.bookmarks.map((entry) => (
                <DropdownMenuItem
                  key={entry.id}
                  title={entry.url}
                  onSelect={() => navigate(entry.url)}
                >
                  <StarIcon className="mr-2 h-3.5 w-3.5 shrink-0" />
                  <span className="truncate">{entry.title}</span>
                </DropdownMenuItem>
              ))
            )}
            <DropdownMenuSeparator />
            <DropdownMenuItem
              data-browser-all-bookmarks
              onSelect={() => openLibrary('bookmarks')}
            >
              {t('browser_all_bookmarks')}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        <ToolbarButton
          label={t('browser_history')}
          data-browser-toolbar-optional
          onClick={() => openLibrary('history')}
        >
          <ClockIcon className="h-3.5 w-3.5" />
        </ToolbarButton>
        <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
          <DropdownMenuTrigger
            render={
              <Button
                variant="ghost"
                size="icon"
                className="h-8 w-8 shrink-0"
                aria-label={t('browser_menu')}
                title={t('browser_menu')}
              />
            }
          >
            <Settings2Icon className="h-3.5 w-3.5" />
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="end"
            className="w-60 transition-none"
          >
            <DropdownMenuItem onSelect={() => navigate(DEFAULT_BROWSER_URL)}>
              <HouseIcon className="mr-2 h-3.5 w-3.5" />
              {t('browser_home')}
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => openNewTab()}>
              <PlusIcon className="mr-2 h-3.5 w-3.5" />
              {t('browser_new_tab')}
            </DropdownMenuItem>
            <DropdownMenuItem disabled={newTab} onSelect={openFind}>
              <SearchIcon className="mr-2 h-3.5 w-3.5" />
              {t('browser_find')}
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => openLibrary('bookmarks')}>
              <StarIcon className="mr-2 h-3.5 w-3.5" />
              {t('browser_bookmarks')}
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => openLibrary('history')}>
              <ClockIcon className="mr-2 h-3.5 w-3.5" />
              {t('browser_history')}
            </DropdownMenuItem>
            <DropdownMenuItem
              data-browser-import-menu
              onSelect={() => setImportKind('all')}
            >
              <DownloadIcon className="mr-2 h-3.5 w-3.5" />
              {t('browser_import_title')}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <div className="flex items-center justify-between px-2 py-1 text-xs">
              <span>{t('browser_page_zoom')}</span>
              <span className="flex items-center gap-0.5">
                <ToolbarButton
                  label={t('browser_zoom_out')}
                  onClick={() => setZoom(steppedBrowserZoom(zoomFactor, -1))}
                >
                  <MinusIcon className="h-3.5 w-3.5" />
                </ToolbarButton>
                <button
                  aria-label={t('browser_zoom_reset')}
                  title={t('browser_zoom_reset')}
                  className="w-10 text-xs tabular-nums hover:text-primary"
                  onClick={() => setZoom(DEFAULT_BROWSER_ZOOM)}
                >
                  {Math.round(zoomFactor * 100)}%
                </button>
                <ToolbarButton
                  label={t('browser_zoom_in')}
                  onClick={() => setZoom(steppedBrowserZoom(zoomFactor, 1))}
                >
                  <PlusIcon className="h-3.5 w-3.5" />
                </ToolbarButton>
              </span>
            </div>
            <div className="flex items-center justify-between gap-2 px-2 py-2 text-xs">
              <label htmlFor={`browser-search-engine-${rendererInstanceId}`}>
                {t('browser_search_engine')}
              </label>
              <select
                id={`browser-search-engine-${rendererInstanceId}`}
                aria-label={t('browser_search_engine')}
                value={library.preferences.searchEngine}
                onChange={(event) => {
                  void updateLibrary({
                    type: 'preferences',
                    searchEngine: event.target.value as BrowserSearchEngine,
                  }).catch(() => {});
                }}
                className="min-w-0 rounded border border-input bg-background px-1 py-1 text-xs"
              >
                <option value="google">Google</option>
                <option value="duckduckgo">DuckDuckGo</option>
                <option value="bing">Bing</option>
              </select>
            </div>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              disabled={newTab}
              onSelect={() => {
                void getElectronAPI()
                  .openExternalUrl(committedUrl)
                  .catch((error) => setLocalError(String(error)));
              }}
            >
              <ExternalLinkIcon className="mr-2 h-3.5 w-3.5" />
              {t('browser_open_external')}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      {findOpen && (
        <div className="flex min-w-0 items-center gap-1 border-b border-border bg-card/40 px-3 py-1.5">
          <SearchIcon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          <input
            ref={findInputRef}
            aria-label={t('browser_find_placeholder')}
            value={findText}
            onChange={(event) => {
              setFindText(event.target.value);
              runFind(event.target.value);
            }}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.preventDefault();
                closeFind();
              }
              if (event.key === 'Enter') {
                event.preventDefault();
                runFind(findText, !event.shiftKey, false);
              }
            }}
            placeholder={t('browser_find_placeholder')}
            className="min-w-0 flex-1 bg-transparent text-xs outline-hidden"
          />
          <span
            aria-live="polite"
            className="shrink-0 text-2xs tabular-nums text-muted-foreground"
          >
            {!findText.trim()
              ? ''
              : findMatches?.matches
                ? t('browser_find_matches', {
                    active: findMatches.activeMatchOrdinal,
                    total: findMatches.matches,
                  })
                : t('browser_find_no_matches')}
          </span>
          <ToolbarButton
            label={t('browser_find_previous')}
            disabled={!findMatches?.matches}
            onClick={() => runFind(findText, false, false)}
          >
            <ChevronUpIcon className="h-3.5 w-3.5" />
          </ToolbarButton>
          <ToolbarButton
            label={t('browser_find_next')}
            disabled={!findMatches?.matches}
            onClick={() => runFind(findText, true, false)}
          >
            <ChevronDownIcon className="h-3.5 w-3.5" />
          </ToolbarButton>
          <ToolbarButton label={t('browser_find_close')} onClick={closeFind}>
            <XIcon className="h-3.5 w-3.5" />
          </ToolbarButton>
        </div>
      )}
      {libraryError && (
        <div
          role="alert"
          className="flex items-center gap-2 border-b border-border px-3 py-2 text-xs text-destructive"
        >
          <span className="min-w-0 flex-1">
            {t('browser_library_error', { error: libraryError.message })}
          </span>
          <button
            onClick={() => {
              void retryLibrary();
            }}
            className="shrink-0 underline"
          >
            {t('retry')}
          </button>
        </div>
      )}
      <CookieImportBanner />
      <div className="relative min-h-0 flex-1 border-l border-border/40 bg-background">
        <NativeSurfaceAnchor
          surfaceId={browserId}
          rendererInstanceId={rendererInstanceId}
          kind="chat-browser"
          visible={mountRegistered && surfaceVisible && !blocked}
          layoutRevision={layoutRevision}
          ignoreOverlays={webviewMode}
          placeholderImage={
            displayError || newTab || libraryView ? null : placeholderImage
          }
          className="absolute inset-y-0 left-px right-0 overflow-hidden"
          onBounds={handleBounds}
          onDetach={handleDetach}
          onBeforeHide={capturePlaceholder}
          onError={(error) =>
            log.warn('[chat-browser] surface anchor failed', {
              browserId,
              error: String(error),
            })
          }
        />
        {newTab && !libraryView && (
          <BrowserNewTab
            library={library}
            onNavigate={navigate}
            onLibrary={openLibrary}
          />
        )}
        {libraryView && (
          <BrowserLibraryPanel
            key={libraryView}
            kind={libraryView}
            library={library}
            onClose={() => setLibraryView(null)}
            onNavigate={navigate}
            onNewTab={openNewTab}
            onEdit={openBookmark}
            onUpdate={updateLibrary}
            onImport={() => setImportKind(libraryView)}
          />
        )}
        {displayError && !libraryView && (
          <div
            role="alert"
            className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-background px-6 text-center text-sm"
          >
            <InfoIcon className="h-6 w-6 text-destructive" />
            <span className="font-medium">{t('browser_failed_load_page')}</span>
            <span className="max-w-full break-all text-xs text-muted-foreground">
              {committedUrl}
            </span>
            <span className="max-w-full wrap-break-word text-xs text-destructive">
              {displayError}
            </span>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => navigate(committedUrl)}
            >
              <RotateCwIcon className="mr-2 h-3.5 w-3.5" />
              {t('retry')}
            </Button>
          </div>
        )}
      </div>
      {bookmarkDraft && (
        <BookmarkEditor
          key={bookmarkDraft.id ?? bookmarkDraft.url}
          draft={bookmarkDraft}
          pending={libraryPending}
          onClose={() => setBookmarkDraft(null)}
          onSave={(draft) => updateLibrary({ type: 'saveBookmark', ...draft })}
          onRemove={() =>
            updateLibrary({ type: 'removeBookmark', id: bookmarkDraft.id! })
          }
        />
      )}
      {importKind && (
        <BrowserImportDialog
          initialKind={importKind}
          onClose={() => setImportKind(null)}
        />
      )}
    </div>
  );
}
