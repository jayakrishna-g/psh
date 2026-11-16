import { createFileRoute } from '@tanstack/react-router';

import { ArtifactsPage } from '@/features/artifact/library/ArtifactsPage';

export const Route = createFileRoute('/_app/artifacts/')({
  component: ArtifactsPage,
});
