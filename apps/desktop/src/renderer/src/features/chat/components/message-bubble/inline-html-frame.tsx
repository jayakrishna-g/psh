/**
 * A page the agent showed inline (`show_html`), drawn in the reply.
 *
 * It runs in the artifact sandbox page (`public/artifact-sandbox.html`): an
 * iframe sandboxed with scripts only, so the page has an opaque origin (no
 * cookies, storage or reach into the app), cannot open popups, dialogs or
 * forms, and the sandbox page's CSP lets it load from the artifact CDNs and
 * nothing else. The page goes in with the bootstrap from
 * `cairnly-runtime-bindings/inline-html`, which themes it, adds the design kit,
 * reports its height, turns link clicks into requests this component routes
 * like chat links, and lets a button put a follow-up in the composer.
 *
 * The frame is borderless on the chat background and as tall as the page. It
 * mounts at the height the page last reported (`inline-html-memory.ts`), or
 * holds the height the agent measured with `preview_html` until the page
 * reports its own, and fades in once, the first time a live reply shows it.
 *
 * "Open large" shows the same page over the window, as Open Intelligent UI's
 * map expands in place. A fixed box cannot do it here: the message row's paint
 * containment and the list's transforms keep it inside the reply. So the page's
 * box moves into a layer on <body> and back on close with `moveBefore`, which
 * keeps the page as the reader left it (what they typed, where they scrolled).
 * Where a browser lacks it the move reloads the frame and the ready handshake
 * below draws the page again from the start. The reply keeps the page's
 * height meanwhile, so the conversation does not move.
 */

import { memo, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { Maximize2Icon, XIcon } from 'lucide-react';
import {
  clampInlineHtmlHeight,
  injectInlineHtmlBootstrap,
  isInlineHtmlEscape,
  inlineHtmlThemeMessage,
  readInlineHtmlLink,
  readInlineHtmlPrompt,
  readInlineHtmlSize,
} from 'cairnly-runtime-bindings/inline-html';

import { cn } from '@/lib/utils';
import { fillComposer } from '@/chat-dock/dock-actions';
import { useChatSession } from '@/features/chat/providers/chat-session-context';
import { routeChatLink } from './link-actions';
import { inlineHtmlFadesIn, rememberedInlineHtmlHeight, rememberInlineHtmlHeight } from './inline-html-memory';
import { InlineHtmlLiveContext } from './inline-html-live';
import { useInlineVisualTheme } from './inline-visual-theme';

/** Move `node` into `parent`, keeping an iframe's page alive where the browser can. */
function movePage(parent: HTMLElement, node: HTMLElement): void {
  const move = (parent as HTMLElement & { moveBefore?: (node: Node, child: Node | null) => void }).moveBefore;
  if (move) move.call(parent, node, null);
  else parent.appendChild(node);
}

const READY = 'cairnly-artifact-sandbox:ready';
const RENDER = 'cairnly-artifact-sandbox:render';


type InlineHtmlFrameProps = { callId: string; title: string; html: string; reservedHeight?: number };

export const InlineHtmlFrame = memo(function InlineHtmlFrame({ callId, title, html, reservedHeight }: InlineHtmlFrameProps) {
  const live = useContext(InlineHtmlLiveContext);
  const [fades] = useState(() => inlineHtmlFadesIn(callId, live));
  const remembered = rememberedInlineHtmlHeight(callId);
  const [height, setHeight] = useState<number | undefined>(remembered);
  const theme = useInlineVisualTheme();
  // The page goes in with the theme of the moment it first renders; later
  // changes are posted to it, so a theme switch never reloads the page.
  const [firstTheme] = useState(theme);
  const page = useMemo(() => injectInlineHtmlBootstrap(html, firstTheme), [firstTheme, html]);
  const session = useChatSession();
  const frame = useRef<HTMLIFrameElement>(null);
  const src = useMemo(() => new URL('artifact-sandbox.html', window.location.href).toString(), []);
  const { t } = useTranslation(['chat', 'common']);
  // The height the reply holds while the page is open large (null when it is not).
  const [expandedFrom, setExpandedFrom] = useState<number | null>(null);
  const expanded = expandedFrom !== null;
  // Read by the message listener, which outlives renders.
  const expandedRef = useRef(false);
  useLayoutEffect(() => {
    expandedRef.current = expanded;
  }, [expanded]);
  const expandButton = useRef<HTMLButtonElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const target = frame.current?.contentWindow;
      if (!target || event.source !== target) return;
      const type = (event.data as { type?: unknown } | null)?.type;
      if (type === READY) {
        // Every ready is a fresh sandbox (first load, or a reload): show the page again.
        target.postMessage({ type: RENDER, html: page }, '*');
        return;
      }
      if (isInlineHtmlEscape(event.data)) {
        if (expandedRef.current) setExpandedFrom(null);
        return;
      }
      const size = readInlineHtmlSize(event.data);
      if (size !== undefined) {
        const next = clampInlineHtmlHeight(size);
        // Open large, the page lays out wider; remember only its height in the reply.
        if (!expandedRef.current) rememberInlineHtmlHeight(callId, next);
        setHeight(next);
        return;
      }
      // Links and follow-ups come only from a click the reader made in this
      // frame, which focuses it. A follow-up waits in the composer for the
      // reader to send; a page never sends one itself.
      if (document.activeElement !== frame.current) return;
      const url = readInlineHtmlLink(event.data);
      if (url) {
        routeChatLink(url, { metaKey: false, ctrlKey: false }, session);
        return;
      }
      const prompt = readInlineHtmlPrompt(event.data);
      if (prompt) fillComposer(session?.paneId, prompt);
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [callId, page, session]);

  useEffect(() => {
    // The sandbox's opaque origin is reachable only with "*"; this sends theme tokens.
    frame.current?.contentWindow?.postMessage(inlineHtmlThemeMessage(theme), '*');
  }, [theme]);

  // The layer for the large view: made on first open and kept for the frame's
  // life, so closing can move the page home before anything unmounts.
  const [layer, setLayer] = useState<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!expanded || layer) return;
    const element = document.createElement('div');
    document.body.append(element);
    setLayer(element);
  }, [expanded, layer]);
  useEffect(() => () => layer?.remove(), [layer]);
  const open = expanded && layer !== null;

  const home = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const node = box.current;
    const target = stage.current;
    const back = home.current;
    // The expand button stays mounted while open, so this is the one focus returns to.
    const button = expandButton.current;
    if (!open || !node || !target || !back) return;
    movePage(target, node);
    closeButton.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setExpandedFrom(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      if (back.isConnected) movePage(back, node);
      else node.remove();
      button?.focus({ preventScroll: true });
    };
  }, [open]);

  const close = () => setExpandedFrom(null);
  const shown = height !== undefined;
  // Room held for the page before it reports a size: what it reported last
  // time, else what the agent measured; the page stays hidden until it reports.
  const held = height ?? reservedHeight ?? 0;
  return (
    <div className="group/inline-html relative w-full" style={{ height: expanded ? expandedFrom : held }}>
      <div ref={home} className="h-full w-full">
        <div
          ref={box}
          className={open ? 'mx-auto w-full max-w-[900px]' : 'h-full w-full'}
          style={open ? { height: height ?? 0 } : undefined}
        >
          <iframe
            ref={frame}
            src={src}
            title={title}
            sandbox="allow-scripts"
            referrerPolicy="no-referrer"
            // Until the page reports its size it is invisible, so it never paints
            // at a wrong height; a page shown before mounts at its own height.
            className={cn(
              'block h-full w-full border-0 bg-transparent',
              shown ? 'opacity-100' : 'opacity-0',
              fades && 'transition-opacity duration-300 ease-out motion-reduce:transition-none',
            )}
            style={{ colorScheme: theme.appearance }}
            data-inline-html={callId}
          />
        </div>
      </div>
      {/* Kept mounted while open, so closing can return focus to it. */}
      {shown && (
        <button
          ref={expandButton}
          type="button"
          title={t('chat:drawing_expand')}
          aria-label={t('chat:drawing_expand')}
          onClick={() => setExpandedFrom(held)}
          className="absolute right-0 top-0 z-10 -translate-y-full rounded p-1 text-muted-foreground opacity-0 transition-opacity hover:bg-hover hover:text-foreground focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring group-hover/inline-html:opacity-100"
        >
          <Maximize2Icon className="size-3.5" />
        </button>
      )}
      {layer &&
        createPortal(
          <div hidden={!open} className="fixed inset-0 z-50">
            <div aria-hidden className="absolute inset-0 bg-black/40 animate-in fade-in-0" onClick={close} />
            <div
              role="dialog"
              aria-modal
              aria-label={title}
              className="absolute inset-6 flex flex-col overflow-hidden rounded-2xl border border-border bg-background shadow-2xl animate-in fade-in-0 zoom-in-95"
            >
              <div className="flex shrink-0 items-center gap-2 border-b border-border px-4 py-2">
                <span className="min-w-0 flex-1 truncate text-sm font-medium">{title}</span>
                <button
                  ref={closeButton}
                  type="button"
                  title={t('common:close')}
                  aria-label={t('common:close')}
                  onClick={close}
                  className="rounded p-1 text-muted-foreground transition-colors hover:bg-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <XIcon className="size-4" />
                </button>
              </div>
              {/* Empty to React: the page's box is moved in while open. */}
              <div ref={stage} className="min-h-0 flex-1 overflow-auto overscroll-contain px-6 py-4" />
            </div>
          </div>,
          layer,
        )}
    </div>
  );
});
