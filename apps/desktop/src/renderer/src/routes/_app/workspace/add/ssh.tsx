import { createFileRoute, useNavigate } from '@tanstack/react-router';
import { SSHWorkspaceSetup } from '@/features/workspace/components/SSHWorkspaceSetup';

export const Route = createFileRoute('/_app/workspace/add/ssh')({
  validateSearch: (search: Record<string, unknown>): { spaceId?: string } => ({
    spaceId: typeof search.spaceId === 'string' ? search.spaceId : undefined,
  }),
  component: SSHWorkspaceRoute,
});

function SSHWorkspaceRoute() {
  const search = Route.useSearch();
  const nav = useNavigate();
  return <SSHWorkspaceSetup spaceId={search.spaceId}
    onBack={() => void nav({ to: '/workspace/add' })}
    onComplete={(workspaceId) => nav({ to: '/workspace/$workspaceId/chat/new', params: { workspaceId } })} />;
}
