/**
 * The glyph for each template group.
 *
 * Its own module because TemplateCard.tsx may only export components:
 * Vite's fast refresh gives up on a file that mixes them with anything
 * else, and the lint rule that enforces it is a CI gate.
 */
import {
  CalendarClock,
  FileBarChart,
  FolderGit2,
  GitPullRequest,
  type LucideIcon,
} from 'lucide-react';

import type { TemplateGroup } from './templates';

/** One mark per group, so a card is recognisable before it is read. */
export const GROUP_ICONS: Record<TemplateGroup, LucideIcon> = {
  reports: FileBarChart,
  meetings: CalendarClock,
  'code-review': GitPullRequest,
  workspace: FolderGit2,
};
