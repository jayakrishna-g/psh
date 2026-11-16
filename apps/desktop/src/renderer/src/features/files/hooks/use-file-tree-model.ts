import { useEffect, useRef, useState } from 'react';
import { FileTree, type FileTreeOptions } from '@pierre/trees';

/** Keep the controller alive for the mounted surface, including effect replay. */
export function useFileTreeModel(options: FileTreeOptions) {
  const [model] = useState(() => new FileTree(options));
  const generation = useRef(0);
  useEffect(() => {
    const mountedGeneration = ++generation.current;
    return () => {
      // The installed useFileTree hook destroys the controller during Strict
      // Mode replay and replaces it on the next render, losing the first click.
      // Layout teardown already detaches its DOM. Defer final disposal one
      // microtask so a replay can reclaim the same model; real unmounts clean up.
      queueMicrotask(() => {
        if (generation.current === mountedGeneration) model.cleanUp();
      });
    };
  }, [model]);
  return { model };
}
