import { useMemo } from 'react';
import { Files, GitBranch, Layers } from 'lucide-react';
import type { ComposerPreferences } from 'cairnly-runtime-bindings/types';
import { mrFollowupActions } from '../lib/mr-agent-prompts';
import { runMrChatAction } from '../lib/mr-chat-dispatcher';
import {
  type MrChatAction,
} from '../lib/mr-chat-context';
import { useMrChatContext } from '../hooks/use-mr-chat-context';

const FOLLOWUP_ICONS: Partial<Record<MrChatAction, typeof Layers>> = {
  'summarize-overall': Layers,
  'summarize-files': Files,
  rebase: GitBranch,
};

interface MrChatSummaryFollowupsProps {
  chatId: string;
  workspaceId: string;
  runtimeUrl: string | null;
  paneId?: string;
  composerPreferences: ComposerPreferences;
  userMessageCount: number;
  /** Hide while the agent is streaming to avoid double-sends. */
  disabled?: boolean;
}

export function MrChatSummaryFollowups({
  chatId,
  workspaceId,
  runtimeUrl,
  paneId,
  composerPreferences,
  userMessageCount,
  disabled,
}: MrChatSummaryFollowupsProps) {
  const handoff = useMrChatContext(workspaceId, chatId, runtimeUrl);
  const ctx = handoff.context;

  const actions = useMemo(
    () => mrFollowupActions(Boolean(ctx?.checkoutPath)),
    [ctx?.checkoutPath],
  );

  if (userMessageCount === 0 || !runtimeUrl) return null;
  if (!ctx) return null;

  const run = (action: MrChatAction) => {
    if (disabled) return;
    const lease = handoff.capture();
    if (!lease) return;
    void runMrChatAction(
      lease,
      action,
      composerPreferences,
      { paneId, continuing: true },
    );
  };

  return (
    <div className="mb-2 flex flex-wrap items-center gap-1.5">
      <span className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
        Suggested
      </span>
      {actions.map((action) => {
        const Icon = FOLLOWUP_ICONS[action.id] ?? Layers;
        return (
          <button
            key={action.id}
            type="button"
            disabled={disabled || !handoff.enabled}
            title={action.description}
            onClick={() => run(action.id)}
            className="inline-flex items-center gap-1 rounded-md border border-border/70 bg-card px-2 py-1 text-xs font-medium text-foreground transition-colors hover:bg-hover disabled:pointer-events-none disabled:opacity-50"
          >
            <Icon className="h-3 w-3 shrink-0 text-primary" />
            {action.label}
          </button>
        );
      })}
    </div>
  );
}
