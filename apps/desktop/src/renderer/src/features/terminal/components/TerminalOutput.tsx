import { forwardRef, useEffect, useImperativeHandle, useLayoutEffect, useRef } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { cn } from '@/lib/utils';
import { observeThemeChanges, withAlpha } from '@/lib/theme-colors';
import { buildTerminalTheme, loadTerminalFont, terminalFontFamily } from '../lib/terminal-theme';
import { terminalSettingsManager } from '../lib/terminal-settings';

export type TerminalOutputHandle = { getText: () => string };

/** Renders captured output only; process ownership stays with Runtime. */
export const TerminalOutput = forwardRef<TerminalOutputHandle, { output: string; label: string; scrollFade?: boolean }>(
  function TerminalOutput({ output, label, scrollFade = false }, ref) {
    const containerRef = useRef<HTMLDivElement>(null);
    const terminalRef = useRef<Terminal | null>(null);
    const latestOutput = useRef(output);
    const latestLabel = useRef(label);
    useLayoutEffect(() => {
      latestOutput.current = output;
      latestLabel.current = label;
    });
    const updateRef = useRef<((snapshot: string) => void) | null>(null);

    useImperativeHandle(ref, () => ({ getText: () => {
      const buffer = terminalRef.current?.buffer.active;
      if (!buffer) return '';
      const lines: string[] = [];
      for (let index = 0; index < buffer.length; index++) {
        const line = buffer.getLine(index);
        if (!line) continue;
        const text = line.translateToString(!buffer.getLine(index + 1)?.isWrapped);
        if (line.isWrapped && lines.length) lines[lines.length - 1] += text;
        else lines.push(text);
      }
      return lines.join('\n').trimEnd();
    } }), []);

    useEffect(() => {
      const container = containerRef.current;
      if (!container) return;
      let disposed = false;
      let opened = false;
      const fontRequests = { latest: 0 };
      let frame = 0;
      const settings = terminalSettingsManager.get();
      const fontSize = () => Number.parseFloat(getComputedStyle(container).fontSize);
      const theme = () => {
        const colors = buildTerminalTheme();
        return {
          ...colors,
          // xterm blends selection against the background's RGB even when its
          // alpha is zero. Keep the app surface color beneath the transparency.
          background: withAlpha(colors.background, 0),
          cursor: '#00000000', overviewRulerBorder: '#00000000',
        };
      };
      const terminal = new Terminal({
        fontFamily: terminalFontFamily(), fontSize: fontSize(),
        fontWeight: 'normal', fontWeightBold: 'bold', letterSpacing: 0,
        lineHeight: settings.lineHeight, scrollback: settings.scrollbackLines,
        // xterm also uses this width for its DOM scrollbar and fitting gutter.
        overviewRuler: { width: 8 },
        cursorBlink: false, cursorInactiveStyle: 'none', disableStdin: true,
        convertEol: true, screenReaderMode: true, allowTransparency: true, theme: theme(),
      });
      terminalRef.current = terminal;
      const updateFade = () => {
        if (!scrollFade || disposed) return;
        const { viewportY, baseY } = terminal.buffer.active;
        // xterm scrolls a virtual buffer, so drive the app's existing fade from
        // its scroll position instead of a CSS scroll timeline.
        container.style.setProperty('--scroll-fade-t', viewportY > 0 ? 'var(--_scroll-fade-size-t)' : '0px');
        container.style.setProperty('--scroll-fade-b', viewportY < baseY ? 'var(--_scroll-fade-size-b)' : '0px');
      };
      const fadeSubscriptions = scrollFade ? [
        terminal.onScroll(updateFade), terminal.onWriteParsed(updateFade), terminal.onResize(updateFade),
      ] : [];
      updateFade();
      const fit = new FitAddon();
      terminal.loadAddon(fit);
      const fitNow = () => {
        if (!disposed && opened && container.clientWidth > 0 && container.clientHeight > 0) fit.fit();
        updateFade();
      };
      const scheduleFit = () => {
        if (disposed || frame) return;
        frame = requestAnimationFrame(() => { frame = 0; fitNow(); });
      };
      const syncFont = async () => {
        const request = ++fontRequests.latest;
        const family = terminalFontFamily();
        const size = fontSize();
        await loadTerminalFont(family, size);
        if (disposed || request !== fontRequests.latest) return;
        terminal.options.fontFamily = family;
        terminal.options.fontSize = size;
        if (!opened) {
          terminal.open(container);
          opened = true;
          terminal.textarea?.setAttribute('aria-readonly', 'true');
          terminal.textarea?.setAttribute('aria-label', latestLabel.current);
        }
        fitNow();
      };
      void syncFont();

      // Snapshots append normally, but bounded tails and authoritative results
      // can replace them. Serialize replacement after outstanding writes, and
      // coalesce updates while xterm is parsing to avoid duplicate output.
      let applied = '';
      let pending: string | null = null;
      let writing = false;
      const flush = () => {
        if (disposed || writing || pending === null) return;
        const snapshot = pending;
        pending = null;
        if (snapshot === applied) return;
        const append = snapshot.startsWith(applied);
        const distanceFromBottom = terminal.buffer.active.baseY - terminal.buffer.active.viewportY;
        const data = append ? snapshot.slice(applied.length) : snapshot;
        if (!append) terminal.reset();
        applied = snapshot;
        writing = true;
        terminal.write(data, () => {
          if (disposed) return;
          writing = false;
          if (!append && distanceFromBottom > 0) {
            terminal.scrollToLine(Math.max(0, terminal.buffer.active.baseY - distanceFromBottom));
          }
          flush();
        });
      };
      const update = (snapshot: string) => { pending = snapshot; flush(); };
      updateRef.current = update;
      update(latestOutput.current);

      const resize = new ResizeObserver(scheduleFit);
      resize.observe(container);
      const stopThemeSync = observeThemeChanges(() => {
        terminal.options.theme = theme();
        void syncFont();
      });
      const stopSettingsSync = terminalSettingsManager.subscribe(() => {
        const next = terminalSettingsManager.get();
        terminal.options.lineHeight = next.lineHeight;
        terminal.options.scrollback = next.scrollbackLines;
        scheduleFit();
      });
      document.fonts.addEventListener('loadingdone', scheduleFit);
      void document.fonts.ready.then(scheduleFit);
      return () => {
        disposed = true;
        pending = null;
        updateRef.current = null;
        terminalRef.current = null;
        if (frame) cancelAnimationFrame(frame);
        resize.disconnect();
        stopThemeSync();
        stopSettingsSync();
        for (const subscription of fadeSubscriptions) subscription.dispose();
        document.fonts.removeEventListener('loadingdone', scheduleFit);
        terminal.dispose();
      };
    }, [scrollFade]);

    useEffect(() => { updateRef.current?.(output); }, [output]);
    useEffect(() => { terminalRef.current?.textarea?.setAttribute('aria-label', label); }, [label]);

    return <div className="h-40 min-w-0 overflow-hidden p-2">
      <div ref={containerRef} className={cn('h-full w-full text-xs', scrollFade && 'scroll-fade-y')}
        style={scrollFade ? { animation: 'none' } : undefined} />
    </div>;
  },
);
