import { useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { ArrowUpRight, ChevronDown, Circle, CircleAlert, Clock3, Hourglass, LoaderCircle, MessageCircle, Radio } from 'lucide-react';
import { runtimeJson } from 'cairnly-runtime-bindings/api';
import type { StructuredMessage } from 'cairnly-runtime-bindings/structured';
import { useUser } from '@/providers/host-state-provider';
import { useConversationVisible } from '@/chat-dock/conversation-visibility';
import { useChatSession } from '@/features/chat/providers/chat-session-context';
import { routeChatLink } from '@/features/chat/components/message-bubble/link-actions';
import { Badge } from '@/ui/badge';
import { Button } from '@/ui/button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/ui/collapsible';
import { buildChatDeepLink } from '@shared/chat-route';
import { cn } from '@/lib/utils';
import { assignmentStatus, coordinatorChatIds, type WorkerActivity } from './coordinator-assignment-data';
import { refreshManagerLists } from './api';

type Worker = WorkerActivity & { chat_id: string; workspace_id: string; title: string | null; workspace_root: string };
const icons = { input: MessageCircle, attention: CircleAlert, running: LoaderCircle, tests: Hourglass,
  ci: Radio, waiting: Hourglass, background: Clock3, queued: Clock3, resuming: Radio, idle: Circle };

export function CoordinatorMessageAssignments({ message, runtimeUrl, latest }: {
  message: Pick<StructuredMessage, 'contentParts' | 'content'>; runtimeUrl?: string; latest?: boolean;
}) {
  const chatIds = useMemo(() => coordinatorChatIds(message.contentParts, message.content), [message.contentParts, message.content]);
  return chatIds.length > 0 ? <CoordinatorAssignments chatIds={chatIds} runtimeUrl={runtimeUrl} latest={latest} /> : null;
}

export function CoordinatorAssignments({ chatIds, runtimeUrl, latest = false }: {
  chatIds: string[]; runtimeUrl?: string; latest?: boolean;
}) {
  const { t } = useTranslation('chat');
  const [open, setOpen] = useState(false);
  const user = useUser();
  const visible = useConversationVisible();
  const session = useChatSession();
  const client = useQueryClient();
  const ids = useMemo(() => [...chatIds].sort(), [chatIds]);
  const identity = user?.id ?? user?.email ?? user?.open_id;
  const status = useQuery({
    queryKey: ['manager-worker-status', runtimeUrl, identity, ids],
    queryFn: () => runtimeJson<{ chats: Worker[] }>(runtimeUrl!, `/api/manager/worker-status?${new URLSearchParams(ids.map(id => ['chat_id', id]))}`),
    enabled: Boolean(open && visible && runtimeUrl && identity && ids.length),
    staleTime: 5_000,
    refetchInterval: open && visible && latest ? 5_000 : false,
    refetchIntervalInBackground: false,
    retry: 1,
  });
  if (!chatIds.length) return null;
  const byId = new Map((status.data?.chats ?? []).map(worker => [worker.chat_id, worker]));
  const workers = chatIds.flatMap(id => byId.has(id) ? [byId.get(id)!] : []);
  return (
    <Collapsible open={open} onOpenChange={setOpen} className="mt-2 w-full max-w-xl" data-coordinator-assignments>
      <CollapsibleTrigger render={<Button variant="ghost" size="sm" className="w-full justify-start gap-2 text-muted-foreground" data-coordinator-assignments-toggle />}>
        {t('coordinator_assignments')} <span className="text-muted-foreground">{chatIds.length}</span>
        <ChevronDown data-icon="inline-end" className={open ? 'rotate-180' : undefined} aria-hidden />
      </CollapsibleTrigger>
      <CollapsibleContent>
        {status.isError ? <div role="alert" className="flex items-center gap-2 px-3 py-2 text-xs text-muted-foreground">
          {t('coordinator_assignments_error')}
          <Button size="xs" variant="ghost" onClick={() => void status.refetch()}>{t('manager_retry')}</Button>
        </div> : status.isLoading ? <p role="status" className="px-3 py-2 text-xs text-muted-foreground">{t('coordinator_assignments_loading')}</p> : <>
          <ul className="divide-y divide-border/60 rounded-lg border border-border/60 bg-card/40" aria-label={t('coordinator_assignments')}>
            {workers.map(worker => {
              const state = assignmentStatus(worker);
              const Icon = icons[state];
              const monitor = worker.task_monitors?.find(item => item.listening);
              const showWakeup = monitor && ['tests', 'ci', 'waiting', 'resuming'].includes(state);
              const href = buildChatDeepLink(worker.workspace_id, worker.chat_id);
              const title = worker.title || t('manager_untitled_chat');
              return <li key={worker.chat_id} data-coordinator-assignment={state}>
                <a href={href} onClick={event => {
                  event.preventDefault();
                  routeChatLink(href, event, session, () => refreshManagerLists(client));
                }} className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2 rounded-md px-3 py-2.5 transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                  <span className="flex min-w-0 flex-1 basis-40 flex-col gap-1">
                    <span className="truncate text-sm font-medium">{title}</span>
                    <span className="truncate text-xs text-muted-foreground">{monitor?.description || worker.workspace_root.split(/[\\/]/).filter(Boolean).at(-1)}</span>
                    {showWakeup && <span className="text-xs text-muted-foreground">{t(state === 'resuming' ? 'coordinator_resume_queued' : 'coordinator_auto_resume')}</span>}
                  </span>
                  <Badge variant="secondary" className="gap-1.5"><Icon className={cn('size-3', state === 'running' && 'animate-spin motion-reduce:animate-none')} aria-hidden />{t(`coordinator_assignment_${state}`)}</Badge>
                  <ArrowUpRight className="size-3.5 text-muted-foreground" aria-hidden />
                </a>
              </li>;
            })}
          </ul>
          {workers.length < chatIds.length && <p className="px-3 py-2 text-xs text-muted-foreground">{t('coordinator_assignments_unavailable')}</p>}
        </>}
      </CollapsibleContent>
    </Collapsible>
  );
}
