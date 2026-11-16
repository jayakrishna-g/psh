/**
 * TemplatesPage — the full-page template catalogue.
 *
 * Templates used to sit in the Scheduled page's right-hand pane, where they
 * took most of a screen named for your tasks. They are a creation surface,
 * not a monitoring one, so they get their own page and the Scheduled page
 * goes back to being the list.
 *
 * The form opens here rather than back on Scheduled, so you stay where you
 * were browsing.
 */
import { useState } from 'react';
import { useNavigate } from '@tanstack/react-router';

import { PageHeader } from '@/ui/page-header';
import { useRuntimeUrl } from '@/providers/host-state-provider';

import { TemplatesBrowser } from './TemplatesBrowser';
import { CreateScheduledTaskModal } from './CreateScheduledTaskModal';
import type { ScheduledTask } from '../types';

export function TemplatesPage() {
  const runtimeUrl = useRuntimeUrl() || '';
  const navigate = useNavigate();
  /** A picked template, or `{}` for the empty form from New task. */
  const [draft, setDraft] = useState<Partial<ScheduledTask> | null>(null);

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-background">
      <PageHeader
        title="Templates"
        description="Ready-made tasks. Using one fills in the New task form; nothing runs until you save it."
      />
      {/* Nobody should have to go back a page to start from nothing, and the
          offer sits beside the search rather than in the title bar: both are
          ways of answering "which task", on the page's own column. */}
      <TemplatesBrowser
        runtimeUrl={runtimeUrl}
        onUse={setDraft}
        onNewTask={() => setDraft({})}
      />
      {draft && (
        <CreateScheduledTaskModal
          runtimeUrl={runtimeUrl}
          // `{}` is the empty form; anything else seeds it. Either way this
          // is the create path, never the edit one.
          prefill={Object.keys(draft).length > 0 ? draft : null}
          onClose={() => setDraft(null)}
          // Saved, so the task now exists and this page is no longer where
          // the user is looking. Cancelling leaves them here to keep browsing.
          onCreated={() => void navigate({ to: '/scheduled-tasks' })}
        />
      )}
    </div>
  );
}
