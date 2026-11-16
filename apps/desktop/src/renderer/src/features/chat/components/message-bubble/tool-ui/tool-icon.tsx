import { memo } from 'react';
import {
  AppWindow,
  Bookmark,
  Bot,
  Clock,
  File,
  FilePlus,
  FileSearch,
  Folder,
  Globe,
  Layers,
  Lightbulb,
  Link,
  ListChecks,
  ListOrdered,
  MessageCircleQuestion,
  Pencil,
  Plug,
  Search,
  Sparkles,
  SquareTerminal,
  Terminal,
  Wrench,
  type LucideIcon,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import type { ToolKind } from './tool-kind';

/**
 * One plain, familiar glyph per kind of step — a file, a folder, a
 * magnifier, a pencil, a prompt — drawn with a light stroke so a column of
 * rows reads as quiet texture beside the words, not as a row of badges.
 */
const TOOL_ICONS: Record<ToolKind | 'reasoning' | 'group', LucideIcon> = {
  read: File,
  write: FilePlus,
  edit: Pencil,
  list: Folder,
  glob: FileSearch,
  grep: Search,
  command: Terminal,
  shell: SquareTerminal,
  'web-search': Globe,
  'web-fetch': Link,
  todo: ListChecks,
  memory: Bookmark,
  plan: ListOrdered,
  skill: Sparkles,
  task: Bot,
  question: MessageCircleQuestion,
  browser: AppWindow,
  time: Clock,
  mcp: Plug,
  generic: Wrench,
  reasoning: Lightbulb,
  group: Layers,
};

type ToolKindIconProps = {
  kind: ToolKind | 'reasoning' | 'group';
  className?: string;
};

/** The glyph a tool row leads with; one per kind so a turn scans at a glance. */
export const ToolKindIcon = memo(function ToolKindIcon({ kind, className }: ToolKindIconProps) {
  const Icon = TOOL_ICONS[kind];
  return (
    <Icon
      aria-hidden
      data-tool-icon={kind}
      strokeWidth={1.5}
      className={cn('size-3.5 shrink-0', className)}
    />
  );
});
