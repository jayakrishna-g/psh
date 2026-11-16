import { useQuery } from '@tanstack/react-query';

import { getElectronAPI } from '@/lib/rpc';
import type { EditorId } from '@/lib/rpc';

type EditorAvailability = Record<EditorId, boolean>;

const EDITOR_CACHE_MS = 5 * 60_000;

let cachedAvailability: { value: EditorAvailability; expiresAt: number } | null = null;
let inflightAvailability: Promise<EditorAvailability> | null = null;

async function getInstalledEditors(force = false): Promise<EditorAvailability> {
  const now = Date.now();
  if (!force && cachedAvailability && cachedAvailability.expiresAt > now) {
    return cachedAvailability.value;
  }
  if (!force && inflightAvailability) return inflightAvailability;

  inflightAvailability = getElectronAPI()
    .detectEditors()
    .then((value) => {
      cachedAvailability = { value, expiresAt: Date.now() + EDITOR_CACHE_MS };
      return value;
    })
    .finally(() => {
      inflightAvailability = null;
    });

  return inflightAvailability;
}

function useInstalledEditors() {
  return useQuery({
    queryKey: ['desktop', 'editors', 'installed'],
    queryFn: () => getInstalledEditors(),
    staleTime: EDITOR_CACHE_MS,
    gcTime: 30 * 60_000,
    refetchOnWindowFocus: false,
  });
}

export { getInstalledEditors, useInstalledEditors };
export type { EditorAvailability };
