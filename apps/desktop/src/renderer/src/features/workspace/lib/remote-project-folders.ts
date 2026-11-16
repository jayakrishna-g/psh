import { parentFolderPath } from '@/features/files/lib/folder-path-input';

type RemoteMachine = { host: string; user: string; port: number };
type RemoteProjectRecord = RemoteMachine & { remoteRoot: string; updatedAt?: string };

function onMachine(project: RemoteMachine, machine: RemoteMachine): boolean {
  return project.host.trim().toLowerCase() === machine.host.trim().toLowerCase()
    && project.port === machine.port
    // An SSH config alias may supply the user, leaving it blank on one side.
    && (!project.user || !machine.user || project.user === machine.user);
}

/**
 * The folders on a machine that already hold projects, most used first, so
 * a new project can start beside them. The top level and home as typed are
 * left out; the picker always offers those.
 */
export function remoteProjectFolders(
  projects: readonly RemoteProjectRecord[],
  machine: RemoteMachine,
  limit = 4,
): string[] {
  const folders = new Map<string, { count: number; latest: number }>();
  for (const project of projects) {
    if (!onMachine(project, machine)) continue;
    const folder = parentFolderPath(project.remoteRoot);
    if (!folder || folder === '/' || folder === '~') continue;
    const seen = folders.get(folder) ?? { count: 0, latest: 0 };
    seen.count += 1;
    seen.latest = Math.max(seen.latest, Date.parse(project.updatedAt ?? '') || 0);
    folders.set(folder, seen);
  }
  return [...folders.entries()]
    .sort(([, left], [, right]) => right.count - left.count || right.latest - left.latest)
    .slice(0, limit)
    .map(([folder]) => folder);
}
