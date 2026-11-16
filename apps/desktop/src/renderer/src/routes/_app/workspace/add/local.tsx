import { createFileRoute, useNavigate } from '@tanstack/react-router';
import { LocalWorkspaceSetup } from '@/features/workspace/components/LocalWorkspaceSetup';

export const Route = createFileRoute('/_app/workspace/add/local')({
  component: LocalWorkspaceRoute,
});

function LocalWorkspaceRoute() {
  const nav = useNavigate();
  return <LocalWorkspaceSetup
    onBack={() => void nav({ to: '/workspace/add' })}
    onComplete={(workspaceId) => nav({ to: '/workspace/$workspaceId/chat/new', params: { workspaceId } })} />;
}
