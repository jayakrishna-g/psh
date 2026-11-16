import { createFileRoute } from '@tanstack/react-router';

import { SharedArtifactPage } from '@/features/artifact/library/SharedArtifactPage';

export const Route = createFileRoute('/_app/artifacts/shared/$shareId')({
  component: SharedArtifactRoute,
});

function SharedArtifactRoute() {
  const { shareId } = Route.useParams();
  return <SharedArtifactPage key={shareId} shareId={shareId} />;
}
