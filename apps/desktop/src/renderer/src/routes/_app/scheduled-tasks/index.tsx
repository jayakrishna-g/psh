import { createFileRoute } from '@tanstack/react-router';
import { ScheduledTasksPage } from '@/features/scheduled-tasks/components/ScheduledTasksPage';
import { isStatusFilter, type StatusFilter } from '@/features/scheduled-tasks/lib/task-filter';

type ScheduledTasksSearch = {
  status?: StatusFilter;
};

export const Route = createFileRoute('/_app/scheduled-tasks/')({
  validateSearch: (search: Record<string, unknown>): ScheduledTasksSearch => ({
    status: isStatusFilter(search.status) ? search.status : undefined,
  }),
  component: function ScheduledTasksRoute() {
    const search = Route.useSearch();
    return <ScheduledTasksPage initialStatus={search.status} />;
  },
});
