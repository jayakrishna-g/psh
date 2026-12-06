/**
 * A code artifact's live preview, and what it shows instead of a blank frame:
 * a building state while the agent makes it or the preview loads, and a
 * failure with a way to get it fixed. `ArtifactStage` puts them together; the
 * Artifacts panel, the full-page viewer and a shared artifact's page use it.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { CodeIcon, TriangleAlertIcon, WrenchIcon, XIcon } from 'lucide-react';
import type { ArtifactBackdrop, ArtifactStatus } from 'cairnly-runtime-bindings/artifact';
import type { ArtifactKind } from 'cairnly-runtime-bindings/types';

import { cn } from '@/lib/utils';
import { Button } from '@/ui/button';
import { ArtifactHtmlFrame, type ArtifactFrameAnnotate, type ArtifactFrameStatus } from './artifact-html-frame';
import { ARTIFACT_CATEGORY_COLORS } from './artifact-icons';
import { ArtifactKindSketch } from './ArtifactKindSketch';
import { artifactCategory, artifactHasCanvas, artifactSandboxPage } from './artifact-kinds';

/** How long a preview may take to load before the view says it is slow. */
const SLOW_AFTER_MS = 15_000;

export type ArtifactRenderError = Extract<ArtifactStatus, { state: 'error' }>;

/** The failure as one line, for the user and for the agent asked to fix it. */
export function renderErrorText(error: ArtifactRenderError, limit = 400): string {
  const text = error.message ? `${error.title}: ${error.message}` : error.title;
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

/** The kind as a noun in a sentence: "poster", "deck", "page", "document". */
export function useArtifactNoun(kind: ArtifactKind): string {
  const { t } = useTranslation('chat');
  return t(`artifact_noun_${artifactCategory(kind)}`);
}

/** The kind's sketch, breathing, while it is being made or loaded. */
export function ArtifactBuildingState({ kind, building }: { kind: ArtifactKind; building: boolean }) {
  const { t } = useTranslation('chat');
  const noun = useArtifactNoun(kind);
  const category = artifactCategory(kind);
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setSlow(true), SLOW_AFTER_MS);
    return () => window.clearTimeout(timer);
  }, []);
  return (
    <div
      role="status"
      aria-live="polite"
      className="absolute inset-0 flex flex-col items-center justify-center gap-5 bg-background p-6 text-center animate-in fade-in duration-300"
    >
      <span
        aria-hidden
        className={cn(
          'cairnly-glossy-card relative block aspect-3/2 w-44 overflow-hidden rounded-2xl border',
          ARTIFACT_CATEGORY_COLORS[category].text,
        )}
      >
        <span
          className="absolute inset-0"
          style={{
            background:
              'linear-gradient(160deg, color-mix(in srgb, currentColor 22%, transparent), color-mix(in srgb, currentColor 6%, transparent) 70%)',
          }}
        />
        <ArtifactKindSketch
          category={category}
          className="absolute inset-0 m-auto h-[82%] w-[82%] animate-pulse motion-reduce:animate-none"
        />
      </span>
      <span className="flex max-w-sm flex-col gap-1">
        <span className="shimmer text-sm font-medium text-foreground">
          {building ? t('artifact_building', { kind: noun }) : t('artifact_preparing', { kind: noun })}
        </span>
        <span className="text-xs text-muted-foreground">
          {slow && !building ? t('artifact_preparing_slow') : building ? t('artifact_building_hint') : ' '}
        </span>
      </span>
    </div>
  );
}

/** The preview failed to load or render: what went wrong, and a way to get it fixed. */
export function ArtifactErrorState({
  kind,
  error,
  onFix,
  onShowSource,
}: {
  kind: ArtifactKind;
  error: ArtifactRenderError;
  onFix?: () => void;
  onShowSource?: () => void;
}) {
  const { t } = useTranslation('chat');
  const noun = useArtifactNoun(kind);
  return (
    <div role="alert" className="absolute inset-0 flex items-center justify-center overflow-y-auto bg-background p-6">
      <div className="flex w-full max-w-md flex-col items-center gap-3 text-center">
        <span className="flex size-10 items-center justify-center rounded-full bg-destructive/10 text-destructive">
          <TriangleAlertIcon className="size-5" aria-hidden />
        </span>
        <span className="flex flex-col gap-1">
          <span className="text-sm font-medium text-foreground">{t('artifact_render_failed', { kind: noun })}</span>
          <span className="text-xs text-muted-foreground">{t('artifact_render_failed_hint')}</span>
        </span>
        <pre className="max-h-36 w-full overflow-auto whitespace-pre-wrap wrap-break-word rounded-lg border bg-muted/40 px-3 py-2 text-left font-mono text-xs text-muted-foreground">
          {renderErrorText(error, 2000)}
        </pre>
        <span className="flex flex-wrap justify-center gap-2">
          {onFix && (
            <Button size="sm" onClick={onFix}>
              <WrenchIcon size="1em" />
              {t('artifact_fix_with_cairnly')}
            </Button>
          )}
          {onShowSource && (
            <Button size="sm" variant="outline" onClick={onShowSource}>
              <CodeIcon size="1em" />
              {t('artifact_source')}
            </Button>
          )}
        </span>
      </div>
    </div>
  );
}

/** A failure after the artifact rendered (it broke while being used): a line above it, not instead of it. */
export function ArtifactErrorBanner({
  kind,
  error,
  onFix,
  onDismiss,
}: {
  kind: ArtifactKind;
  error: ArtifactRenderError;
  onFix?: () => void;
  onDismiss: () => void;
}) {
  const { t } = useTranslation('chat');
  const noun = useArtifactNoun(kind);
  return (
    <div role="alert" className="flex shrink-0 items-center gap-2 border-b border-border/60 bg-destructive/5 px-3 py-1.5 text-xs">
      <TriangleAlertIcon className="size-3.5 shrink-0 text-destructive" aria-hidden />
      <span className="min-w-0 flex-1 truncate text-foreground" title={renderErrorText(error, 2000)}>
        {t('artifact_runtime_failed', { kind: noun })}{' '}
        <span className="text-muted-foreground">{renderErrorText(error, 200)}</span>
      </span>
      {onFix && (
        <Button size="xs" variant="outline" className="shrink-0" onClick={onFix}>
          <WrenchIcon size="1em" />
          {t('artifact_fix_with_cairnly')}
        </Button>
      )}
      <Button
        size="icon-xs"
        variant="ghost"
        className="shrink-0 text-muted-foreground"
        onClick={onDismiss}
        aria-label={t('artifact_dismiss_error')}
        title={t('artifact_dismiss_error')}
      >
        <XIcon size="1em" />
      </Button>
    </div>
  );
}

function readColors(element: HTMLElement): ArtifactBackdrop {
  const style = getComputedStyle(element);
  return { background: style.backgroundColor, foreground: style.color };
}

/**
 * The surface and text colours of `ref`'s element, kept current as the app's
 * theme or colour mode changes, so a preview can sit on the app's own surface.
 * Undefined until the element has been measured (before the first paint).
 */
export function useHostColors(ref: RefObject<HTMLElement | null>): ArtifactBackdrop | undefined {
  const [colors, setColors] = useState<ArtifactBackdrop>();
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const update = () =>
      setColors((current) => {
        const next = readColors(element);
        return current?.background === next.background && current.foreground === next.foreground ? current : next;
      });
    update();
    // Themes and colour modes restyle the root (its class and inline tokens);
    // read the result once the browser has applied it.
    let frame = 0;
    const observer = new MutationObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(update);
    });
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style', 'data-theme'] });
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [ref]);
  return colors;
}

/** The frame's status for one version of the artifact; a new version starts loading again. */
type FrameStatus = { state: 'loading' } | { state: 'rendered'; lateError?: ArtifactRenderError } | ArtifactRenderError;

type ArtifactStageProps = {
  kind: ArtifactKind;
  /** The kind it is shown as, when not its own (an html report is a document). */
  look?: ArtifactKind;
  content: string;
  title: string;
  /** Identifies this version of the content; a new one reloads the preview. */
  version: string;
  /** Its images and fonts as URLs, by the `assets/…` path it references them by. */
  assets?: Readonly<Record<string, string>>;
  /** Its assets are still on their way: wait for them rather than show it without. */
  assetsPending?: boolean;
  /** The agent is working on it: a failure is a half-written file, not a fault. */
  building?: boolean;
  annotate?: ArtifactFrameAnnotate;
  /** Ask for a fix (absent where none can be asked). */
  onFix?: (error: ArtifactRenderError) => void;
  onShowSource?: () => void;
};

/**
 * A code artifact running in the sandbox, on the app's own surface. Until it
 * reports that it rendered, its kind's sketch says it is being built or
 * loaded; if it fails, the failure says so and offers a fix (while the agent
 * is still writing it, it stays "being built"). A failure after it rendered
 * shows as a line above it, keeping it on screen.
 */
export function ArtifactStage({
  kind,
  look = kind,
  content,
  title,
  version,
  assets,
  assetsPending = false,
  building = false,
  annotate,
  onFix,
  onShowSource,
}: ArtifactStageProps) {
  const root = useRef<HTMLDivElement>(null);
  const backdrop = useHostColors(root);
  const page = useMemo(
    () =>
      backdrop && !assetsPending
        ? artifactSandboxPage(kind, content, title, { annotatable: true, reportStatus: true, backdrop, assets })
        : null,
    [assets, assetsPending, backdrop, content, kind, title],
  );
  // A changed asset reloads the preview like a changed file does.
  const assetsKey = Object.entries(assets ?? {})
    .map(([path, url]) => `${path}:${url.length}`)
    .join(',');
  const contentKey = `${version}:${assetsKey}:${backdrop?.background}:${backdrop?.foreground}`;
  const [frame, setFrame] = useState<{ key: string; status: FrameStatus }>({ key: '', status: { state: 'loading' } });
  const status: FrameStatus = frame.key === contentKey ? frame.status : { state: 'loading' };
  const onStatus = useCallback(
    (next: ArtifactFrameStatus) =>
      setFrame((current) => {
        const previous = current.key === contentKey ? current.status : null;
        if (next.state === 'error' && previous?.state === 'rendered') {
          return { key: contentKey, status: { state: 'rendered', lateError: next } };
        }
        return { key: contentKey, status: next };
      }),
    [contentKey],
  );
  const lateError = status.state === 'rendered' ? status.lateError : undefined;

  return (
    <div ref={root} data-artifact-status={status.state} className="relative flex min-h-0 flex-1 flex-col bg-background">
      {lateError && !building && (
        <ArtifactErrorBanner
          kind={look}
          error={lateError}
          onFix={onFix && (() => onFix(lateError))}
          onDismiss={() => setFrame({ key: contentKey, status: { state: 'rendered' } })}
        />
      )}
      <div className="relative min-h-0 flex-1">
        {page !== null && (
          <ArtifactHtmlFrame
            contentKey={contentKey}
            html={page}
            title={title}
            onStatus={onStatus}
            annotate={annotate}
            className={cn(
              'absolute inset-0 transition-opacity duration-200',
              status.state !== 'rendered' && 'opacity-0',
              artifactHasCanvas(kind) && 'bg-transparent',
            )}
          />
        )}
        {(status.state === 'loading' || (status.state === 'error' && building)) && (
          <ArtifactBuildingState kind={look} building={building} />
        )}
        {status.state === 'error' && !building && (
          <ArtifactErrorState kind={look} error={status} onFix={onFix && (() => onFix(status))} onShowSource={onShowSource} />
        )}
      </div>
    </div>
  );
}
