import { createFileRoute } from '@tanstack/react-router';
import { TemplatesPage } from '@/features/scheduled-tasks/components/TemplatesPage';

export const Route = createFileRoute('/_app/scheduled-tasks/templates')({
  component: TemplatesPage,
});
