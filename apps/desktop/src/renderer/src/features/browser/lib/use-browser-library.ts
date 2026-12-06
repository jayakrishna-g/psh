import { useEffect } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { getElectronAPI } from '@/lib/rpc';
import {
  emptyBrowserLibrary,
  type BrowserLibraryUpdate,
} from '@shared/browser-library-types';
import { settleSync } from '@/lib/settle';

const libraryKey = ['browser-library'] as const;
export function useBrowserLibrary() {
  const client = useQueryClient();
  const api = getElectronAPI();
  const query = useQuery({
    queryKey: libraryKey,
    enabled: Boolean(api),
    queryFn: () => api.getBrowserLibrary(),
  });
  const mutation = useMutation({
    mutationFn: (request: BrowserLibraryUpdate) =>
      getElectronAPI().updateBrowserLibrary(request),
    onSuccess: (data) => client.setQueryData(libraryKey, data),
  });
  useEffect(
    () =>
      api?.onBrowserLibraryChanged((data) =>
        client.setQueryData(libraryKey, data),
      ),
    [api, client],
  );
  useEffect(() => {
    if (!query.data || query.data.legacyHistoryImported) return;
    /* A malformed legacy cache must not stop the browser. */
    settleSync(() => {
      const raw = localStorage.getItem('cairnly-desktop-browser-history');
      const entries = raw ? JSON.parse(raw)?.entries : [];
      void getElectronAPI()
        .updateBrowserLibrary({
          type: 'importLegacyHistory',
          entries: Array.isArray(entries) ? entries : [],
        })
        .then((data) => {
          client.setQueryData(libraryKey, data);
          localStorage.removeItem('cairnly-desktop-browser-history');
        })
        .catch(() => {});
    });
  }, [client, query.data?.legacyHistoryImported]);
  return {
    library: query.data ?? emptyBrowserLibrary(),
    updateLibrary: mutation.mutateAsync,
    libraryError: mutation.error ?? query.error,
    libraryPending: mutation.isPending,
    retryLibrary: () =>
      mutation.error && mutation.variables
        ? mutation.mutateAsync(mutation.variables).catch(() => {})
        : query.refetch(),
  };
}
