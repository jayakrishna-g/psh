import type { ReactNode } from 'react';
import { ComposerAttachment } from '../composer-attachment';

/**
 * The strip tucked under the chat composer, as the proposal drew it (T3 Code's
 * worktree strip): the git island, with the branch the next message works on,
 * its merge request, pipeline and changes. The Space and project are already
 * in the sidebar and the header, so the strip leaves them out. A resting
 * composer moves its mode and model row in beside the island, as T3's strip
 * hosts its resting controls, so the two never stack as two strips.
 */
export function RunContextStrip({
  controls,
  children,
}: {
  /** The resting composer's mode and model row. */
  controls?: ReactNode;
  /** The git island, which hides itself outside a repository. */
  children?: ReactNode;
}) {
  return (
    <ComposerAttachment
      edge="bottom"
      elevated
      data-run-context-strip
      data-resting={controls ? '' : undefined}
      // Hidden while nothing in it shows: no controls and no repository.
      className="flex min-w-0 items-center gap-2 px-2 text-xs text-muted-foreground empty:hidden [&:not(:has(>div:not(:empty)))]:hidden"
    >
      {controls && <div className="min-w-0 flex-1">{controls}</div>}
      {/* The island is a size container (it drops the repository name when
          narrow), so beside the controls it takes a share, not its content's width. */}
      {children && <div className={controls ? 'min-w-0 w-2/5 shrink-0' : 'min-w-0 flex-1'}>{children}</div>}
    </ComposerAttachment>
  );
}
