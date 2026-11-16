import { createFileRoute } from '@tanstack/react-router';
import { NewChatPage } from '@/features/chat/components/NewChatPage';
import { newChatSearch } from '@/features/chat/lib/new-chat-search';

export const Route = createFileRoute('/_app/workspace/')({
  validateSearch: newChatSearch,
  component: function WorkspaceLandingRoute() {
    const { artifact, prompt } = Route.useSearch();
    return <NewChatPage artifact={artifact} initialPrompt={prompt} />;
  },
});
