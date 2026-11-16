/**
 * TerminalSession — a single xterm + PTY instance rendered inside a dockview panel.
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { ClipboardAddon } from '@xterm/addon-clipboard';
import { SearchAddon } from '@xterm/addon-search';
import {
  ChevronDownIcon,
  ChevronUpIcon,
  PlayIcon,
  SquareIcon,
  TerminalIcon,
  XIcon,
  SearchIcon,
} from 'lucide-react';
import { getElectronAPI } from '@/lib/rpc';
import type { PtyCreateOpts, PtyCreateResult, PtySessionInfo } from '@/lib/rpc';
import { Button } from '@/ui/button';
import { cn } from '@/lib/utils';
import { observeThemeChanges } from '@/lib/theme-colors';
import { buildTerminalTheme, terminalFontFamily } from '../lib/terminal-theme';
import { useConversationVisible } from '@/chat-dock/conversation-visibility';
import {
  registerTerminalController,
  setActiveTerminal,
} from '@/features/terminal/lib/terminal-actions';
import {
  terminalSettingsManager,
} from '@/features/terminal/lib/terminal-settings';

function targetIdentity(target: PtyCreateOpts | null): string {
  if (!target) return 'none';
  if (target.type === 'local') return `local:${target.cwd}`;
  return [
    'ssh',
    target.configAlias ?? '',
    target.host ?? '',
    target.user ?? '',
    target.port ?? '',
    target.cwd ?? '',
    target.identityFile ?? '',
    target.sessionMode ?? '',
  ].join(':');
}

function shouldConfirmPaste(data: string): boolean {
  if (data.length < 4) return false;
  const lineBreaks = (data.match(/\r\n|\r|\n/g) ?? []).length;
  return lineBreaks > 0;
}

function targetLabel(
  session: PtySessionInfo | null,
  target: PtyCreateOpts | null,
  t: (key: string) => string,
): string {
  const value = session?.target ?? target;
  if (!value) return t('terminal');
  if (value.type === 'ssh') {
    return value.configAlias || value.host || t('ssh_label');
  }
  return value.cwd || t('local');
}

type TerminalSessionProps = {
  ptyId: string;
  target: PtyCreateOpts | null;
  attachExisting?: boolean;
  initialName?: string;
  workspaceId?: string;
  /** Close the host dockview panel — wired from `TerminalPanelInner` via
   * `props.api.close()`. The Kill button also calls this so killing the
   * PTY removes the tab. */
  onClose?: () => void;
};

export function TerminalSession({
  ptyId,
  target,
  attachExisting = false,
  initialName,
  workspaceId,
  onClose,
}: TerminalSessionProps) {
  const { t } = useTranslation('chat');
  const containerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const searchAddonRef = useRef<SearchAddon | null>(null);
  const sessionRef = useRef<PtySessionInfo | null>(null);
  const visible = useConversationVisible();
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const isAvailable = useCallback(() => {
    const container = containerRef.current;
    return visibleRef.current && !!container && container.clientWidth > 0 && container.clientHeight > 0;
  }, []);

  const [session, setSession] = useState<PtySessionInfo | null>(null);
  const [showSearch, setShowSearch] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const targetKey = targetIdentity(target);

  const markActive = useCallback(() => {
    setActiveTerminal(ptyId);
  }, [ptyId]);

  const writeInput = useCallback((data: string) => {
    const api = getElectronAPI();
    const currentSettings = terminalSettingsManager.get();
    if (
      currentSettings.confirmMultiLinePaste &&
      shouldConfirmPaste(data) &&
      !window.confirm(t('terminal_confirm_paste_multiline'))
    ) {
      return;
    }
    api.ptyWrite(ptyId, data);
  }, [ptyId, t]);

  const clearTerminal = useCallback(() => {
    termRef.current?.clear();
    void getElectronAPI().ptyClearBuffer(ptyId);
  }, [ptyId]);

  const copySelection = useCallback(() => {
    const selection = termRef.current?.getSelection();
    if (selection) void navigator.clipboard?.writeText(selection);
  }, []);

  const pasteClipboard = useCallback(() => {
    if (!navigator.clipboard) return;
    void navigator.clipboard.readText().then((text) => {
      if (text) writeInput(text);
    });
  }, [writeInput]);

  const selectAll = useCallback(() => {
    termRef.current?.selectAll();
  }, []);

  const restartTerminal = useCallback(() => {
    const api = getElectronAPI();
    termRef.current?.clear();
    void api.ptyRestart(ptyId).then((result) => {
      if (!result.ok) {
        termRef.current?.write(`\r\n\x1b[31m${t('terminal_failed_restart', { error: result.error })}\x1b[0m\r\n`);
      }
    });
  }, [ptyId, t]);

  const killTerminal = useCallback(() => {
    const current = sessionRef.current;
    const isAlreadyExited = current?.status === 'exited';
    if (
      !isAlreadyExited &&
      current?.status === 'running' &&
      terminalSettingsManager.get().confirmKillRunningProcess &&
      !window.confirm(t('terminal_confirm_kill_process'))
    ) {
      return;
    }
    if (!isAlreadyExited) {
      getElectronAPI().ptyKill(ptyId);
      termRef.current?.write(`\r\n\x1b[90m${t('terminal_killed')}\x1b[0m\r\n`);
    }
    // Closing the host tab also tears down the session — keeps "Kill" and
    // "Close tab" as one action so users don't see a stale exited terminal.
    onClose?.();
  }, [ptyId, onClose, t]);

  const findNext = useCallback(() => {
    searchAddonRef.current?.findNext(searchQuery);
  }, [searchQuery]);

  const findPrev = useCallback(() => {
    searchAddonRef.current?.findPrevious(searchQuery);
  }, [searchQuery]);

  const toggleSearch = useCallback(() => {
    setShowSearch((v) => !v);
  }, []);

  useEffect(() => {
    const api = getElectronAPI();
    if (!containerRef.current) return;
    let disposed = false;

    const initialSettings = terminalSettingsManager.get();
    const term = new Terminal({
      fontFamily: terminalFontFamily(),
      fontSize: initialSettings.fontSize,
      letterSpacing: 0,
      lineHeight: initialSettings.lineHeight,
      cursorBlink: initialSettings.cursorBlink,
      cursorStyle: initialSettings.cursorStyle,
      scrollback: initialSettings.scrollbackLines,
      theme: buildTerminalTheme(),
      allowProposedApi: true,
    });
    termRef.current = term;

    const fitAddon = new FitAddon();
    fitAddonRef.current = fitAddon;
    term.loadAddon(fitAddon);

    const searchAddon = new SearchAddon();
    searchAddonRef.current = searchAddon;
    term.loadAddon(searchAddon);

    term.loadAddon(new WebLinksAddon());
    term.loadAddon(new ClipboardAddon());

    term.open(containerRef.current);
    fitAddon.fit();

    const applySession = (next: PtySessionInfo, replay?: string) => {
      if (disposed) {
        if (next.lifetime === 'workspace' && next.status === 'running') {
          void api.ptyDetach(ptyId);
        } else {
          api.ptyKill(ptyId);
        }
        return;
      }
      sessionRef.current = next;
      setSession(next);
      if (replay) term.write(replay);
    };

    if (attachExisting) {
      void api.ptyReplay(ptyId).then((result) => {
        if (result.ok) applySession(result.session, result.replay);
        else term.write(`\r\n\x1b[31m${t('terminal_failed_attach', { error: result.error })}\x1b[0m\r\n`);
      });
    } else if (target) {
      const createOpts: PtyCreateOpts = {
        ...target,
        cols: term.cols,
        rows: term.rows,
        workspaceId,
        lifetime: initialSettings.sessionLifetime,
        name: initialName,
      };
      void api.ptyCreate(ptyId, createOpts).then((result: PtyCreateResult) => {
        if (result.ok) {
          applySession(result.session, result.replay);
        } else {
          term.write(
            `\r\n\x1b[31m${t('terminal_failed_start', { error: result.error })}\x1b[0m\r\n` +
            `\x1b[90m${t('terminal_rebuild_hint')}\x1b[0m\r\n`,
          );
        }
      });
    }

    const inputDisposable = term.onData(writeInput);

    const unsubData = api.onPtyData((id, data) => {
      if (id === ptyId) term.write(data);
    });
    const unsubExit = api.onPtyExit((id, code) => {
      if (id === ptyId) {
        term.write(`\r\n\x1b[90m${t('terminal_process_exited', { code })}\x1b[0m\r\n`);
      }
    });
    const unsubStatus = api.onPtyStatus((id, nextSession) => {
      if (id !== ptyId) return;
      sessionRef.current = nextSession;
      setSession(nextSession);
    });

    const unregisterController = registerTerminalController({
      id: ptyId,
      isAvailable,
      clear: clearTerminal,
      copy: copySelection,
      paste: pasteClipboard,
      selectAll,
      find: toggleSearch,
      restart: restartTerminal,
      kill: killTerminal,
    });

    const ro = new ResizeObserver(() => {
      requestAnimationFrame(() => {
        if (!fitAddonRef.current || !termRef.current || !isAvailable()) return;
        try {
          fitAddon.fit();
          api.ptyResize(ptyId, term.cols, term.rows);
        } catch {
          /* container may be hidden / zero-sized during transitions */
        }
      });
    });
    ro.observe(containerRef.current);

    const stopThemeSync = observeThemeChanges(() => {
      term.options.theme = buildTerminalTheme();
      term.options.fontFamily = terminalFontFamily();
      requestAnimationFrame(() => {
        if (!isAvailable()) return;
        try {
          fitAddon.fit();
          api.ptyResize(ptyId, term.cols, term.rows);
        } catch {
          /* ignore hidden containers */
        }
      });
    });

    const settingsUnsub = terminalSettingsManager.subscribe(() => {
      const next = terminalSettingsManager.get();
      term.options.fontSize = next.fontSize;
      term.options.lineHeight = next.lineHeight;
      term.options.cursorBlink = next.cursorBlink;
      term.options.cursorStyle = next.cursorStyle;
      term.options.scrollback = next.scrollbackLines;
      requestAnimationFrame(() => {
        if (!isAvailable()) return;
        try {
          fitAddon.fit();
          api.ptyResize(ptyId, term.cols, term.rows);
        } catch {
          /* ignore hidden containers */
        }
      });
    });

    if (isAvailable()) term.focus();

    return () => {
      disposed = true;
      const current = sessionRef.current;
      stopThemeSync();
      settingsUnsub();
      ro.disconnect();
      unregisterController();
      inputDisposable.dispose();
      unsubData();
      unsubExit();
      unsubStatus();
      if (current?.lifetime === 'workspace' && current.status === 'running') {
        void api.ptyDetach(ptyId);
      } else {
        api.ptyKill(ptyId);
      }
      term.dispose();
      termRef.current = null;
      fitAddonRef.current = null;
      searchAddonRef.current = null;
      sessionRef.current = null;
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ptyId, attachExisting, targetKey, workspaceId]);

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'f') {
        const isTerminalFocused = document.activeElement?.closest('.xterm');
        if (!isAvailable() || !isTerminalFocused || !containerRef.current?.contains(isTerminalFocused)) return;
        e.preventDefault();
        toggleSearch();
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [isAvailable, toggleSearch]);

  const status = session?.status ?? 'running';
  const isExited = status === 'exited';

  return (
    <div
      className="relative flex h-full flex-col bg-background"
      onMouseDown={markActive}
      onFocus={markActive}
    >
      <div className="workbench-content-header">
        <TerminalIcon className="h-3.5 w-3.5 text-muted-foreground" />
        <div className="min-w-0 flex-1">
          <div className="truncate text-xs text-muted-foreground">{targetLabel(session, target, t)}</div>
        </div>
        <Button variant="ghost" size="icon" className="h-6 w-6" onClick={toggleSearch} title={t('terminal_find_shortcut')}>
          <SearchIcon className="h-3 w-3" />
        </Button>
        <div className="mx-1 h-4 w-px bg-border/60" aria-hidden />
        {isExited ? (
          <Button variant="ghost" size="icon" className="h-6 w-6" onClick={restartTerminal} title={t('restart')}>
            <PlayIcon className="h-3 w-3" />
          </Button>
        ) : (
          <Button
            variant="ghost"
            size="icon"
            className="h-6 w-6 text-destructive hover:text-destructive"
            onClick={killTerminal}
            title={t('kill_close_tab')}
          >
            <SquareIcon className="h-3 w-3" />
          </Button>
        )}
      </div>

      {showSearch && (
        <div className="flex h-8 shrink-0 items-center gap-2 border-b border-border/40 bg-muted/30 px-3">
          <SearchIcon className="h-3 w-3 shrink-0 text-muted-foreground" />
          <input
            type="text"
            autoFocus
            placeholder={t('find_in_terminal')}
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') e.shiftKey ? findPrev() : findNext();
              if (e.key === 'Escape') setShowSearch(false);
            }}
            className="min-w-0 flex-1 bg-transparent text-xs outline-hidden placeholder:text-muted-foreground"
          />
          <Button variant="ghost" size="icon" className="h-5 w-5" onClick={findPrev} title={t('previous')}>
            <ChevronUpIcon className="h-3 w-3" />
          </Button>
          <Button variant="ghost" size="icon" className="h-5 w-5" onClick={findNext} title={t('next')}>
            <ChevronDownIcon className="h-3 w-3" />
          </Button>
          <Button variant="ghost" size="icon" className="h-5 w-5" onClick={() => setShowSearch(false)} title={t('close')}>
            <XIcon className="h-3 w-3" />
          </Button>
        </div>
      )}

      <div ref={containerRef} className={cn('min-h-0 flex-1 px-1 py-1', showSearch && 'pt-0')} />
    </div>
  );
}
