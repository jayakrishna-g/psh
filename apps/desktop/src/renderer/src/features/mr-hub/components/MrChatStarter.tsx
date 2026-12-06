import {
  Activity,
  CheckCircle2,
  FileSearch,
  Files,
  GitBranch,
  Layers,
  MessageSquare,
  MessageSquareReply,
  ShieldAlert,
  Sparkles,
  Wrench,
} from 'lucide-react';
import { Button } from '@/ui/button';
import type { ComposerPreferences } from 'cairnly-runtime-bindings/types';
import { MR_CHAT_ACTIONS } from '../lib/mr-agent-prompts';
import { runMrChatAction } from '../lib/mr-chat-dispatcher';
import {
  type MrChatAction,
  type MrChatContext,
} from '../lib/mr-chat-context';
import { ExternalLink } from 'lucide-react';
import { useMrChatContext } from '../hooks/use-mr-chat-context';

const ICONS: Record<MrChatAction, typeof Sparkles> = {
  summarize: Sparkles,
  'summarize-overall': Layers,
  'summarize-files': Files,
  review: FileSearch,
  fix: Wrench,
  pipeline: Activity,
  rebase: GitBranch,
  'address-review': MessageSquareReply,
  'risk-check': ShieldAlert,
  approve: CheckCircle2,
  custom: MessageSquare,
};

interface MrChatStarterProps {
  chatId: string;
  workspaceId: string;
  /** Null when the workspace runtime is unavailable (e.g. SSH disconnected). */
  runtimeUrl: string | null;
  paneId?: string;
  composerPreferences: ComposerPreferences;
  onCustomFocus?: () => void;
}

export function MrChatStarter({
  chatId,
  workspaceId,
  runtimeUrl,
  paneId,
  composerPreferences,
  onCustomFocus,
}: MrChatStarterProps) {
  const handoff = useMrChatContext(workspaceId, chatId, runtimeUrl);
  const ctx = handoff.context;

  const runAction = (action: MrChatAction) => {
    const lease = handoff.capture();
    if (!lease) return;
    void runMrChatAction(
      lease,
      action,
      composerPreferences,
      { paneId, continuing: false },
    );
    if (action === 'custom') onCustomFocus?.();
  };
  if (!ctx || ctx.started || !handoff.enabled) return null;

  return <MrChatStarterView ctx={ctx} onSelect={runAction} />;
}

export function MrChatStarterView({
  ctx,
  onSelect,
}: {
  ctx: MrChatContext;
  onSelect: (action: MrChatAction) => void;
}) {
  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col items-center gap-4 py-16 px-4 text-center">
      <div className="space-y-1">
        <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
          MR Hub Agent
        </p>
        <h2 className="text-lg font-semibold leading-snug">
          !{ctx.iid}: {ctx.title}
        </h2>
        <p className="text-xs text-muted-foreground">
          {ctx.pathWithNamespace ?? 'GitLab MR'} · {ctx.sourceBranch} →{' '}
          {ctx.targetBranch}
        </p>
        <a
          href={ctx.webUrl}
          target="_blank"
          rel="noreferrer noopener"
          className="inline-flex items-center gap-1 text-xs text-primary hover:underline"
        >
          Open in GitLab
          <ExternalLink className="h-3 w-3" />
        </a>
      </div>

      <p className="max-w-md text-sm text-muted-foreground">
        Pick what you'd like to do. Fix &amp; pipeline modes open Git Diffs and
        Terminal in the checkout so you can review changes and run commands.
      </p>

      <div className="grid w-full max-w-lg gap-2 sm:grid-cols-2">
        {MR_CHAT_ACTIONS.map((action) => {
          const Icon = ICONS[action.id];
          return (
            <button
              key={action.id}
              type="button"
              onClick={() => onSelect(action.id)}
              className="flex flex-col items-start gap-1 rounded-lg border border-border/70 bg-card px-3 py-2.5 text-left transition-colors hover:bg-hover"
            >
              <span className="flex items-center gap-1.5 text-sm font-medium">
                <Icon className="h-3.5 w-3.5 shrink-0 text-primary" />
                {action.label}
              </span>
              <span className="text-xs leading-snug text-muted-foreground">
                {action.description}
              </span>
            </button>
          );
        })}
      </div>

      {ctx.checkoutPath ? (
        <p
          className="font-mono text-xs text-muted-foreground truncate max-w-full"
          title={ctx.checkoutPath}
        >
          checkout: {ctx.checkoutPath}
        </p>
      ) : (
        <p className="text-xs text-warning">
          Checkout still preparing.
        </p>
      )}
    </div>
  );
}

/** Compact action row for the MR Hub sidebar launcher. */
export function MrLauncherActions({
  disabled,
  onOpenChat,
  onAction,
  actionIds,
}: {
  disabled?: boolean;
  onOpenChat: () => void;
  onAction: (action: MrChatAction) => void;
  actionIds?: readonly MrChatAction[];
}) {
  const visibleActions = MR_CHAT_ACTIONS.filter(
    (action) =>
      action.id !== 'custom' && (!actionIds || actionIds.includes(action.id)),
  );

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-col gap-0.5">
        {visibleActions.map((action) => {
          const Icon = ICONS[action.id];
          return (
            <Button
              key={action.id}
              size="sm"
              variant="ghost"
              className="h-8 min-w-0 justify-start px-2 text-left text-xs"
              disabled={disabled}
              onClick={() => onAction(action.id)}
              title={action.description}
            >
              <Icon data-icon="inline-start" />
              <span className="min-w-0">{action.label}</span>
            </Button>
          );
        })}
      </div>
      <Button
        size="sm"
        variant="outline"
        className="h-8 w-full gap-1.5 text-xs"
        onClick={onOpenChat}
        disabled={disabled}
      >
        <MessageSquare data-icon="inline-start" />
        Open MR chat
      </Button>
    </div>
  );
}
