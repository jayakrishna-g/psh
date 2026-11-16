import type { FileTree } from '@pierre/trees';

type ExpandableTree = Pick<FileTree, 'getItem' | 'subscribe'>;

/**
 * Bridges Pierre's path-first tree model to an async directory data source.
 * The callback fires on collapsed -> expanded transitions, including folders
 * that the model expands during its initial construction.
 */
export function subscribeToDirectoryExpansions(
  tree: ExpandableTree,
  directoryPaths: readonly string[],
  onExpand: (path: string) => void,
): () => void {
  let previouslyExpanded = new Set<string>();

  const syncExpandedDirectories = () => {
    const currentlyExpanded = new Set<string>();
    for (const path of directoryPaths) {
      const item = tree.getItem(path);
      if (!item || !('isExpanded' in item)) continue;
      if (!item.isExpanded()) continue;
      currentlyExpanded.add(path);
      if (!previouslyExpanded.has(path)) onExpand(path);
    }
    previouslyExpanded = currentlyExpanded;
  };

  syncExpandedDirectories();
  return tree.subscribe(syncExpandedDirectories);
}
