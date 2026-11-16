import { createFileRoute, useNavigate } from '@tanstack/react-router';
import { DeveloperPage } from '@/features/developer/components/DeveloperPage';
import { useActiveChatId, useActiveWorkspaceId } from '@/providers/host-state-provider';

export const Route = createFileRoute('/developer')({
  component: function StandaloneDeveloperRoute() {
    const nav = useNavigate();
    const activeWorkspaceId = useActiveWorkspaceId();
    const activeChatId = useActiveChatId();
    return (
      <DeveloperPage
        onPreviewOnboarding={() => {
          nav({ to: '/onboarding', search: { preview: '1', returnTo: '/developer' } });
        }}
        onOpenOnboarding={() => {
          nav({ to: '/onboarding' });
        }}
        onBack={() => {
          if (activeWorkspaceId && activeChatId) {
            nav({ to: '/workspace/$workspaceId/chat/$chatId', params: { workspaceId: activeWorkspaceId, chatId: activeChatId } });
            return;
          }
          if (activeWorkspaceId) {
            nav({ to: '/workspace/$workspaceId/chat/new', params: { workspaceId: activeWorkspaceId } });
            return;
          }
          nav({ to: '/workspace' });
        }}
      />
    );
  },
});
