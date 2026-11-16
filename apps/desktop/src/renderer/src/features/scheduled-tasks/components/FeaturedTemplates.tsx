/**
 * A short row of templates for the Scheduled page when it has no tasks.
 *
 * An empty page that only says it is empty leaves you to invent a scheduled
 * task from nothing, which is the hardest version of the question. A handful
 * of real ones answers "what is this for?" by example, and picking one opens
 * the New task form already filled in.
 *
 * Deliberately a few, not the catalogue: the whole set has its own page, and
 * a wall of twenty-five is the same problem as a blank one. The card and the
 * requirement check are shared with that page, so the two never drift.
 */
import { useNavigate } from '@tanstack/react-router';
import { LayoutTemplate } from 'lucide-react';

import { Button } from '@/ui/button';

import { TEMPLATE_GRID } from '../lib/card-grid';
import { FEATURED_TEMPLATE_IDS, TEMPLATES, findTemplate, templateDraft } from '../lib/templates';
import type { ScheduledTask } from '../types';
import { TemplateCard } from './TemplateCard';
import { GROUP_ICONS } from '../lib/group-icons';
import { useUnmetRequirements } from '../lib/use-unmet-requirements';

export function FeaturedTemplates({
  runtimeUrl,
  onUse,
}: {
  runtimeUrl: string;
  /** Seeds the New task form; nothing runs until it is saved. */
  onUse: (draft: Partial<ScheduledTask>) => void;
}) {
  const navigate = useNavigate();
  const unmet = useUnmetRequirements(runtimeUrl);
  const featured = FEATURED_TEMPLATE_IDS.map(findTemplate).filter(
    (template) => template !== undefined,
  );

  if (featured.length === 0) return null;

  return (
    <div className="w-full">
      <div className="mb-1 flex items-center justify-between gap-2">
        <h4 className="text-2xs font-medium uppercase tracking-wide text-muted-foreground">
          Start from a template
        </h4>
        <Button
          size="sm"
          variant="ghost"
          className="gap-1 text-muted-foreground"
          onClick={() => void navigate({ to: '/scheduled-tasks/templates' })}
        >
          <LayoutTemplate className="size-3.5" />
          All {TEMPLATES.length}
        </Button>
      </div>
      <div className={TEMPLATE_GRID}>
        {featured.map((template) => (
          <TemplateCard
            key={template.id}
            template={template}
            Icon={GROUP_ICONS[template.group]}
            unmet={unmet(template)}
            onUse={() => onUse(templateDraft(template))}
          />
        ))}
      </div>
    </div>
  );
}
