import { useState } from 'react';
import type { SpaceSummary } from '@shared/space-types';
import { ChatDock } from './ChatDock';

/** One live working view per visited machine, scoped by the caller's account key. */
export function SpaceChatDocks({ activeSpaceId, spaces, visible }: {
  activeSpaceId: string;
  spaces: ReadonlyArray<Pick<SpaceSummary, 'id' | 'workspaceIds'>>;
  visible: boolean;
}) {
  const [retained, setRetained] = useState<string[]>([]);
  const next = retained.filter(id => spaces.some(space => space.id === id));
  if (visible && !next.includes(activeSpaceId) && spaces.some(space => space.id === activeSpaceId)) {
    next.push(activeSpaceId);
  }
  // Adjust before committing: a removed Space must never get one extra frame.
  if (next.length !== retained.length || next.some((id, index) => id !== retained[index])) setRetained(next);
  return next.map(id => {
    const space = spaces.find(candidate => candidate.id === id)!;
    return <ChatDock key={id} spaceId={id} workspaceIds={space.workspaceIds}
      visible={visible && id === activeSpaceId} />;
  });
}
