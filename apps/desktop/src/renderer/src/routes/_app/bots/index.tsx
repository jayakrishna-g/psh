import { createFileRoute } from '@tanstack/react-router';
import { BotsPage } from '@/features/bots/BotsPage';
import { validateBotsSearch } from '@/features/bots/navigation';

export const Route = createFileRoute('/_app/bots/')({
  component: BotsPage,
  validateSearch: validateBotsSearch,
});
