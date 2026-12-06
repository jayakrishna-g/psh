import { useQuery } from '@tanstack/react-query';
import { Circle, CircleAlert, LaptopIcon, LoaderCircle, ServerIcon, type LucideIcon } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { runtimeJson } from 'cairnly-runtime-bindings/api';
import { DETAILS_CARD_CLASS, DetailRow, SectionHeading, SectionSeparator } from '@/features/chat/components/chat-shell/chat-details-card';
import { useUser } from '@/providers/host-state-provider';
import { useActiveSpace } from '@/providers/space-provider';

type ChatCounts = { attention: number; working: number; other: number };

const rows: { kind: keyof ChatCounts; label: string; Icon: LucideIcon }[] = [
  { kind: 'attention', label: 'coordinator_assignment_attention', Icon: CircleAlert },
  { kind: 'working', label: 'coordinator_assignment_running', Icon: LoaderCircle },
  { kind: 'other', label: 'coordinator_assignment_idle', Icon: Circle },
];

/**
 * The chat details card for Space Manager, which has no project: where it runs,
 * and how the chats it follows are doing at a glance.
 */
export function ManagerDetailsCard({ runtimeUrl }: { runtimeUrl: string }) {
  const { t } = useTranslation('chat');
  const { activeSpace } = useActiveSpace();
  const user = useUser();
  const identity = user?.id ?? user?.email ?? user?.open_id;
  const overview = useQuery({
    queryKey: ['manager-chat-counts', runtimeUrl, identity],
    queryFn: () => runtimeJson<{ counts: ChatCounts }>(runtimeUrl, '/api/manager/overview?limit=1'),
    enabled: Boolean(identity), staleTime: 5_000, refetchInterval: 30_000, refetchIntervalInBackground: false, retry: 1,
  });
  const counts = overview.data?.counts;
  const present = rows.filter(row => (counts?.[row.kind] ?? 0) > 0);
  return (
    <div className={DETAILS_CARD_CLASS} data-manager-details-card>
      <DetailRow icon={activeSpace.kind === 'ssh' ? <ServerIcon size="1em" /> : <LaptopIcon size="1em" />}
        title={activeSpace.name} data-manager-details-space>
        {activeSpace.name}
      </DetailRow>
      {counts && <>
        <SectionSeparator />
        <SectionHeading>{t('manager_details_chats')}</SectionHeading>
        {present.map(({ kind, label, Icon }) => (
          <DetailRow key={kind} icon={<Icon size="1em" />} data-manager-details-count={kind}
            trailing={<span className="tabular-nums text-muted-foreground">{counts[kind]}</span>}>
            {t(label)}
          </DetailRow>
        ))}
        {present.length === 0 && <p className="px-1.5 pb-1 text-xs text-muted-foreground">{t('manager_details_no_chats')}</p>}
      </>}
    </div>
  );
}
