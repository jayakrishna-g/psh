import { ChevronDown } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { ChatHydrationStatus } from '@/features/chat/hooks/use-chat-hydration';
import { SpaceConnectionNotice } from '@/features/spaces/components/SpaceConnectionNotice';
import { useActiveSpace } from '@/providers/space-provider';
import { Button } from '@/ui/button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/ui/collapsible';
import { EmptyState } from '@/ui/empty-state';
import { ChatShellSkeleton } from '@/ui/skeletons';

/** Cold panes share machine recovery; a failed record read only retries itself. */
export function ChatLoadState({ workspaceId, runtimeUrl, hydration, paneId }: {
  workspaceId: string;
  runtimeUrl: string | null;
  hydration: ChatHydrationStatus;
  paneId?: string;
}) {
  const { t } = useTranslation('chat');
  const { t: ts } = useTranslation('sidebar');
  const { spaces } = useActiveSpace();
  const space = spaces.find(candidate => candidate.workspaceIds.includes(workspaceId));
  const name = space?.name ?? t('chat_owning_space');
  const offline = !runtimeUrl || (space?.kind === 'ssh' && !space.connected);
  const notice = space ? <SpaceConnectionNotice space={space} paneId={paneId} /> : null;

  if (offline) {
    return <div className="flex h-full min-h-0 flex-col">
      <EmptyState title={t('chat_not_loaded')} description={t('chat_load_connect_hint', { name })} />
      <div className="mx-auto mb-2 w-full max-w-chat px-2">{notice}</div>
    </div>;
  }

  if (hydration.state === 'error') {
    return <EmptyState title={t('failed_load_chat')} description={t('chat_load_failed_hint', { name })}
      actions={<Collapsible className="flex max-w-md flex-col items-center gap-2">
        <div className="flex items-center gap-2">
          <Button variant="outline" size="sm" onClick={hydration.retry}>{t('retry')}</Button>
          <CollapsibleTrigger render={<Button variant="ghost" size="sm" />}>{ts('space_connection_notice_details')}<ChevronDown aria-hidden data-icon="inline-end" /></CollapsibleTrigger>
        </div>
        <CollapsibleContent className="max-w-full whitespace-pre-wrap wrap-break-word text-xs text-muted-foreground">
          {hydration.error.message}
        </CollapsibleContent>
      </Collapsible>} />;
  }

  return <div className="relative flex h-full min-h-0 flex-col"><ChatShellSkeleton topAccessory={notice} /></div>;
}
