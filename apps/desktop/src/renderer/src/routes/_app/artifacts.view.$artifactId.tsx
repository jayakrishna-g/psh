import { createFileRoute } from '@tanstack/react-router';

import { ArtifactViewerPage } from '@/features/artifact/library/ArtifactViewerPage';

export const Route = createFileRoute('/_app/artifacts/view/$artifactId')({
  component: ArtifactViewerRoute,
});

function ArtifactViewerRoute() {
  const { artifactId } = Route.useParams();
  return <ArtifactViewerPage key={artifactId} artifactId={artifactId} />;
}
