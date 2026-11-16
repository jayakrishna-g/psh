/**
 * InlineTerminal — a small embedded xterm.js terminal for running setup commands.
 * Spawns a local PTY, optionally pre-types a command. Kills PTY on unmount.
 */

import React, { useEffect, useRef } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { getElectronAPI } from '@/lib/rpc';
import { observeThemeChanges } from '@/lib/theme-colors';
import { buildTerminalTheme, loadTerminalFont, terminalFontFamily } from '../lib/terminal-theme';

// The shell has drawn its prompt once its output pauses this long; a shell
// that prints nothing gets the command after the longer wait.
const PROMPT_QUIET_MS = 150;
const PROMPT_FALLBACK_MS = 1500;

type InlineTerminalProps = {
  /** Command to pre-type into the terminal (not auto-executed — user presses Enter) */
  initialCommand?: string;
  /** Height in pixels (default 200) */
  height?: number;
};

export function InlineTerminal({ initialCommand, height = 200 }: InlineTerminalProps) {
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const api = getElectronAPI();
    if (!api || !containerRef.current) return;

    // Its own PTY per mount: a remount (React's dev double-mount) never shares one being killed.
    const ptyId = `inline-pty-${crypto.randomUUID()}`;
    const container = containerRef.current;
    let disposed = false;
    const fontSize = 13; // T3 Code's code size, as code blocks and the file viewer use
    const term = new Terminal({
      fontFamily: terminalFontFamily(),
      fontSize,
      letterSpacing: 0,
      lineHeight: 1.2,
      cursorBlink: true,
      cursorStyle: 'bar',
      scrollback: 1000,
      theme: buildTerminalTheme(),
      allowProposedApi: true,
    });

    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);

    // Opened once the code font has loaded, so xterm measures its cells on it.
    let opened = false;
    void loadTerminalFont(terminalFontFamily(), fontSize).then(() => {
      if (disposed) return;
      term.options.fontFamily = terminalFontFamily();
      term.open(container);
      opened = true;
      fitAddon.fit();
      api.ptyResize(ptyId, term.cols, term.rows);
    });

    // The command is typed once the shell has drawn its prompt and gone
    // quiet; typed sooner, the shell echoes it and then again after a slow
    // prompt (oh-my-zsh, starship). A shell that prints nothing still gets it.
    let typed = !initialCommand;
    let typeTimer: ReturnType<typeof setTimeout> | undefined;
    const typeCommand = () => {
      if (typed || disposed || !initialCommand) return;
      typed = true;
      api.ptyWrite(ptyId, initialCommand);
    };
    const typeWhenQuiet = (delay: number) => {
      if (typed) return;
      clearTimeout(typeTimer);
      typeTimer = setTimeout(typeCommand, delay);
    };

    // Spawn local PTY
    api.ptyCreate(ptyId, { type: 'local', cwd: '' }).then((result) => {
      if (disposed) return;
      if (!result?.ok) {
        term.write(`\r\n\x1b[31mFailed to start terminal: ${result?.error ?? 'unknown'}\x1b[0m\r\n`);
        return;
      }
      typeWhenQuiet(PROMPT_FALLBACK_MS);
    });

    // Wire up data flow
    term.onData((data) => api.ptyWrite(ptyId, data));

    const unsubData = api.onPtyData((id, data) => {
      if (id !== ptyId) return;
      term.write(data);
      typeWhenQuiet(PROMPT_QUIET_MS);
    });
    const unsubExit = api.onPtyExit((id, code) => {
      if (id === ptyId) {
        term.write(`\r\n\x1b[90m[Process exited with code ${code}]\x1b[0m\r\n`);
      }
    });

    // Handle resize
    const ro = new ResizeObserver(() => {
      requestAnimationFrame(() => {
        if (!opened) return;
        fitAddon.fit();
        api.ptyResize(ptyId, term.cols, term.rows);
      });
    });
    ro.observe(container);

    // Follow the app's mode, colours and code font while open.
    const stopThemeSync = observeThemeChanges(() => {
      term.options.theme = buildTerminalTheme();
      term.options.fontFamily = terminalFontFamily();
    });

    return () => {
      disposed = true;
      clearTimeout(typeTimer);
      ro.disconnect();
      stopThemeSync();
      unsubData();
      unsubExit();
      term.dispose();
      api.ptyKill(ptyId);
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps -- runs once

  return (
    <div
      ref={containerRef}
      className="w-full rounded-lg border border-border/40 overflow-hidden"
      style={{ height }}
    />
  );
}
