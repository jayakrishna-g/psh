/**
 * Hook for detecting installed AI apps via Electron IPC.
 */

import { useQuery } from '@tanstack/react-query';
import { getElectronAPI } from '@/lib/rpc';
import type { AiApp } from '@/lib/rpc';
import { queryKeys } from '@/lib/query-keys';

export type { AiApp };

export function useInstalledApps() {
  return useQuery<AiApp[]>({
    queryKey: queryKeys.aiApps(),
    queryFn: () => getElectronAPI().detectAiApps(),
    staleTime: 30_000,
    retry: 1,
  });
}
