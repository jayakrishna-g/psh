import { memo } from 'react';
import { Folder, FolderOpen } from 'lucide-react';
import {
  isWorkspaceIconId,
  workspaceEmojiGlyph,
  type WorkspaceAppearance,
} from '@shared/workspace-appearance';
import { cn } from '@/lib/utils';
import {
  WORKSPACE_COLOR_CLASSES,
  WORKSPACE_ICON_COMPONENTS,
} from '../lib/workspace-icon-registry';

type WorkspaceIconProps = {
  appearance?: WorkspaceAppearance | null;
  /** Default glyph only: show the open folder while the row is expanded. */
  expanded?: boolean;
  /**
   * `glyph` draws the bare icon (sidebar rows); `tile` puts it on a tinted
   * rounded square (hover cards, pickers, tabs).
   */
  variant?: 'glyph' | 'tile';
  /** Sizes the glyph (`glyph`) or the tile (`tile`). */
  className?: string;
  /** Greys the glyph out, e.g. an SSH project whose host is offline. */
  muted?: boolean;
};

/**
 * A project's sidebar identity: the user's icon/emoji and color, or the
 * folder glyph when none was chosen. Pure and memoized, so rows can render it
 * on every stream tick without cost.
 */
export const WorkspaceIcon = memo(function WorkspaceIcon({
  appearance,
  expanded = false,
  variant = 'glyph',
  className,
  muted = false,
}: WorkspaceIconProps) {
  const icon = appearance?.icon;
  const color = appearance?.color ? WORKSPACE_COLOR_CLASSES[appearance.color] : null;
  const emoji = workspaceEmojiGlyph(icon);
  const Glyph = isWorkspaceIconId(icon)
    ? WORKSPACE_ICON_COMPONENTS[icon]
    : expanded ? FolderOpen : Folder;
  const glyphTone = muted ? 'text-sidebar-foreground/35' : color?.text;

  if (variant === 'tile') {
    return (
      <span
        aria-hidden
        data-workspace-icon={icon ?? 'default'}
        className={cn(
          'inline-flex size-7 shrink-0 items-center justify-center rounded-md',
          color?.tile ?? 'bg-muted',
          className,
        )}
      >
        {emoji ? (
          <span className="text-sm leading-none">{emoji}</span>
        ) : (
          <Glyph className={cn('size-[55%]', glyphTone ?? 'text-muted-foreground')} />
        )}
      </span>
    );
  }

  if (emoji) {
    return (
      <span
        aria-hidden
        data-workspace-icon={icon}
        className={cn(
          'inline-flex size-3.5 shrink-0 items-center justify-center text-xs leading-none',
          muted && 'opacity-40 grayscale',
          className,
        )}
      >
        {emoji}
      </span>
    );
  }

  return (
    <Glyph
      aria-hidden
      data-workspace-icon={icon ?? 'default'}
      className={cn('size-3.5 shrink-0', glyphTone, className)}
    />
  );
});
