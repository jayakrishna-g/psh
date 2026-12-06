import { useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import {
  ANNOTATE_MESSAGES,
  parseArtifactElementPick,
  parseArtifactStatus,
  type ArtifactElementPick,
  type ArtifactStatus,
} from 'cairnly-runtime-bindings/artifact';

import { cn } from '@/lib/utils';

/**
 * An HTML artifact, running in `public/artifact-sandbox.html`.
 *
 * The frame is sandboxed without `allow-same-origin`, so the artifact gets an
 * opaque origin: no cookies, no storage, no reach into the app or the
 * Electron bridge. The sandbox page's own Content-Security-Policy lets it load
 * libraries from the allowlisted CDNs and nothing else. The web client ships
 * an identical copy of the page; see it for the message protocol.
 *
 * An annotatable page (built with `annotatable: true`) also talks the annotate
 * protocol (`cairnly-runtime-bindings/artifact`): `annotate.enabled` turns pick
 * mode on in the frame, and picks come back through `annotate.onPick`. A page
 * built with `reportStatus: true` says when it has rendered or failed, through
 * `onStatus`.
 */

const READY = 'cairnly-artifact-sandbox:ready';
const RENDER = 'cairnly-artifact-sandbox:render';

/** What the frame knows of its page: loading (again, after a reload), rendered, or failed. */
export type ArtifactFrameStatus = ArtifactStatus | { state: 'loading' };

export type ArtifactFrameAnnotate = {
  enabled: boolean;
  /** A pick is being commented on; when this turns false the frame drops its outline. */
  hasPick: boolean;
  onPick: (pick: ArtifactElementPick, frame: HTMLIFrameElement) => void;
  /** Escape pressed inside the frame. */
  onExit: () => void;
};

type ArtifactHtmlFrameProps = {
  html: string;
  title: string;
  /** Identifies the content; a new value reloads the sandbox. */
  contentKey: string;
  className?: string;
  annotate?: ArtifactFrameAnnotate;
  /** A still preview (a card thumbnail): transparent, untouchable, out of the tab order. */
  preview?: boolean;
  /** The page rendered or failed (pages built with `reportStatus`), or the frame reloaded. */
  onStatus?: (status: ArtifactFrameStatus) => void;
};

export function ArtifactHtmlFrame({ contentKey, ...props }: ArtifactHtmlFrameProps) {
  return <SandboxFrame key={contentKey} {...props} />;
}

function SandboxFrame({ html, title, className, annotate, preview = false, onStatus }: Omit<ArtifactHtmlFrameProps, 'contentKey'>) {
  const frame = useRef<HTMLIFrameElement>(null);
  const src = useMemo(() => new URL('artifact-sandbox.html', window.location.href).toString(), []);
  const agentReady = useRef(false);
  const latest = useRef(annotate);
  useLayoutEffect(() => {
    latest.current = annotate;
  });
  const reportStatus = useRef(onStatus);
  useLayoutEffect(() => {
    reportStatus.current = onStatus;
  });
  const enabled = annotate?.enabled ?? false;
  const hasPick = annotate?.hasPick ?? false;

  // The sandbox has an opaque origin, so "*" is the only target that reaches
  // it; what is sent is the artifact the frame exists to show, and mode flags.
  const post = (message: object) => frame.current?.contentWindow?.postMessage(message, '*');

  useEffect(() => {
    let rendered = false;
    const render = (target: Window) => target.postMessage({ type: RENDER, html }, '*');
    const onMessage = (event: MessageEvent) => {
      const target = frame.current?.contentWindow;
      if (!target || event.source !== target) return;
      const type = (event.data as { type?: unknown } | null)?.type;
      const status = parseArtifactStatus(event.data);
      if (status) {
        reportStatus.current?.(status);
      } else if (type === READY) {
        // Every ready is a fresh sandbox: the first load, or the frame
        // reloaded (a browser reloads an iframe that moves in the page, as a
        // docked panel's can), which shows the artifact again from scratch.
        if (rendered) {
          agentReady.current = false;
          reportStatus.current?.({ state: 'loading' });
        }
        rendered = true;
        render(target);
      } else if (type === ANNOTATE_MESSAGES.ready) {
        agentReady.current = true;
        target.postMessage({ type: ANNOTATE_MESSAGES.mode, enabled: latest.current?.enabled ?? false }, '*');
      } else if (type === ANNOTATE_MESSAGES.pick && latest.current?.enabled) {
        const pick = parseArtifactElementPick(event.data);
        if (pick && frame.current) latest.current.onPick(pick, frame.current);
      } else if (type === ANNOTATE_MESSAGES.exit && latest.current?.enabled) {
        latest.current.onExit();
      }
    };
    window.addEventListener('message', onMessage);
    // The sandbox may say it is ready before this listens; send the artifact
    // once it has loaded too. A page that already is the artifact ignores it.
    const element = frame.current;
    const onLoad = () => {
      const target = element?.contentWindow;
      if (target) render(target);
    };
    element?.addEventListener('load', onLoad);
    return () => {
      window.removeEventListener('message', onMessage);
      element?.removeEventListener('load', onLoad);
    };
  }, [html]);

  useEffect(() => {
    if (agentReady.current) post({ type: ANNOTATE_MESSAGES.mode, enabled });
  }, [enabled]);

  useEffect(() => {
    if (agentReady.current && !hasPick) post({ type: ANNOTATE_MESSAGES.clear });
  }, [hasPick]);

  return (
    <iframe
      ref={frame}
      src={src}
      title={title}
      sandbox="allow-scripts allow-forms allow-modals"
      // Decks present full screen from inside the frame.
      allow="fullscreen"
      referrerPolicy="no-referrer"
      tabIndex={preview ? -1 : undefined}
      aria-hidden={preview || undefined}
      className={cn(
        'block h-full w-full border-0',
        preview ? 'pointer-events-none bg-transparent' : 'bg-white',
        className,
      )}
    />
  );
}
