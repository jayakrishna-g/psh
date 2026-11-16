/**
 * "Open in GitLab" control for an MR-rooted chat.
 *
 * An icon button, or (`row`) a row of the chat's details card beside the
 * branch's other GitLab rows, so every way of leaving this chat for the code
 * lives in one place. Renders nothing for chats that are not rooted on a
 * merge request.
 */

import { useTranslation } from 'react-i18next';
import GitlabBrand from '@thesvg/react/gitlab';
import { ExternalLink } from 'lucide-react';
import { Button } from '@/ui/button';
import { DETAIL_ROW_ACTION_CLASS, DETAIL_ROW_ICON_CLASS } from '@/ui/detail-row';
import { useMrChatContext } from '../hooks/use-mr-chat-context';

interface MrOpenInGitlabProps {
  chatId: string;
  workspaceId: string;
  variant?: 'icon' | 'row';
}

export function MrOpenInGitlab({ chatId, workspaceId, variant = 'icon' }: MrOpenInGitlabProps) {
  const { t } = useTranslation('chat');
  const { context: ctx } = useMrChatContext(workspaceId, chatId);

  if (!ctx?.webUrl) return null;

  const label = t('mr_open_in_gitlab', { iid: ctx.iid });
  if (variant === 'row') {
    return (
      <button
        type="button"
        className={DETAIL_ROW_ACTION_CLASS}
        onClick={() => window.open(ctx.webUrl, '_blank', 'noopener,noreferrer')}
        title={label}
        data-mr-open-in-gitlab
      >
        <GitlabBrand aria-hidden className={DETAIL_ROW_ICON_CLASS} />
        <span className="min-w-0 flex-1 truncate">{label}</span>
        <ExternalLink aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
      </button>
    );
  }
  return (
    <Button
      variant="ghost"
      size="icon"
      className="h-7 w-7 text-muted-foreground [&_svg]:size-3.5"
      onClick={() => window.open(ctx.webUrl, '_blank', 'noopener,noreferrer')}
      title={label}
      aria-label={label}
    >
      <ExternalLink className="h-4 w-4" />
    </Button>
  );
}
