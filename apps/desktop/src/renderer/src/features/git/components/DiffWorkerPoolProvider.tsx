import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { WorkerPoolContextProvider, useWorkerPool } from '@pierre/diffs/react';
import diffWorkerUrl from '@pierre/diffs/worker/worker-portable.js?url';
import {
  resolveDiffThemeName,
  type CairnlyPierreThemeName,
} from '@/features/git/lib/diff-rendering';

function useDiffThemeName() {
  const [themeName, setThemeName] = useState(resolveDiffThemeName);

  useEffect(() => {
    const observer = new MutationObserver(() => setThemeName(resolveDiffThemeName()));
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
    return () => observer.disconnect();
  }, []);

  return themeName;
}

function DiffWorkerThemeSync({ themeName }: { themeName: CairnlyPierreThemeName }) {
  const workerPool = useWorkerPool();

  useEffect(() => {
    if (!workerPool) return;
    const current = workerPool.getDiffRenderOptions();
    if (current.theme === themeName) return;
    void workerPool.setRenderOptions({ ...current, theme: themeName }).catch(() => undefined);
  }, [themeName, workerPool]);

  return null;
}

export function DiffWorkerPoolProvider({ children }: { children: ReactNode }) {
  const themeName = useDiffThemeName();
  const poolSize = useMemo(() => {
    const cores = Math.max(1, navigator.hardwareConcurrency || 4);
    return Math.max(2, Math.min(6, Math.floor(cores / 2)));
  }, []);

  return (
    <WorkerPoolContextProvider
      poolOptions={{
        workerFactory: () => new Worker(diffWorkerUrl, { type: 'module' }),
        poolSize,
        totalASTLRUCacheSize: 160,
      }}
      highlighterOptions={{
        theme: themeName,
        tokenizeMaxLineLength: 1_000,
      }}
    >
      <DiffWorkerThemeSync themeName={themeName} />
      {children}
    </WorkerPoolContextProvider>
  );
}
