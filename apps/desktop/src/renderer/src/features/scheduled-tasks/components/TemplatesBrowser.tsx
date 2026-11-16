/**
 * The template catalogue as a grid of cards, grouped by what they are for.
 *
 * They are offers, not tasks: picking one opens the New task form, where the
 * schedule can be changed before anything is saved.
 */
import { useMemo, useState } from 'react';
import { Plus, Search } from 'lucide-react';

import { Button } from '@/ui/button';
import { Input } from '@/ui/input';

import { TEMPLATE_GRID } from '../lib/card-grid';
import { TEMPLATE_GROUPS, searchTemplates, templateDraft } from '../lib/templates';
import type { ScheduledTask } from '../types';
import { TemplateCard } from './TemplateCard';
import { GROUP_ICONS } from '../lib/group-icons';
import { useUnmetRequirements } from '../lib/use-unmet-requirements';

export function TemplatesBrowser({
  runtimeUrl,
  onUse,
  onNewTask,
}: {
  runtimeUrl: string;
  onUse: (draft: Partial<ScheduledTask>) => void;
  /** Starting from nothing, offered beside the search rather than in the
   *  title bar: both are ways of answering "which task", and the title bar
   *  cannot line up with the column the page is laid out on. */
  onNewTask?: () => void;
}) {
  const [query, setQuery] = useState('');
  const matches = useMemo(() => searchTemplates(query), [query]);

  // Asked once for the page rather than once per card: every card showing a
  // GitLab requirement is asking the same question.
  const unmet = useUnmetRequirements(runtimeUrl);

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto w-full max-w-[1100px] px-6 pb-10">
        <div className="sticky top-0 z-10 flex items-center gap-2 bg-background py-4">
          <div className="relative min-w-0 max-w-md flex-1">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search templates"
              aria-label="Search templates"
              className="h-9 w-full pl-8"
            />
          </div>
          {onNewTask && (
            <Button size="sm" className="h-9 shrink-0 gap-1" onClick={onNewTask}>
              <Plus className="size-3.5" />
              New task
            </Button>
          )}
        </div>

        {TEMPLATE_GROUPS.map((group) => {
          const items = matches.filter((t) => t.group === group.id);
          if (items.length === 0) return null;
          const Icon = GROUP_ICONS[group.id];
          return (
            <section key={group.id} className="mb-8">
              <h2 className="mb-3 text-2xs font-medium uppercase tracking-wide text-muted-foreground">
                {group.label}
              </h2>
              <div className={TEMPLATE_GRID}>
                {items.map((template) => (
                  <TemplateCard
                    key={template.id}
                    template={template}
                    Icon={Icon}
                    unmet={unmet(template)}
                    onUse={() => onUse(templateDraft(template))}
                  />
                ))}
              </div>
            </section>
          );
        })}

        {matches.length === 0 && (
          <p className="py-6 text-sm text-muted-foreground">
            No templates match “{query.trim()}”.
          </p>
        )}
      </div>
    </div>
  );
}
