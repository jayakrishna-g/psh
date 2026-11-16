import { createFileRoute } from '@tanstack/react-router';
import { NewChatPage } from '@/features/chat/components/NewChatPage';
import { newChatSearch } from '@/features/chat/lib/new-chat-search';

export const Route = createFileRoute('/_app/workspace/$workspaceId/chat/new')({
  validateSearch: newChatSearch,
  component: function WorkspaceNewChatRoute() {
    const { workspaceId } = Route.useParams();
    const { artifact, prompt } = Route.useSearch();
    return <NewChatPage workspaceId={workspaceId} artifact={artifact} initialPrompt={prompt} />;
  },
});
