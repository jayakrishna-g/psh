import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { getElectronAPI } from '@/lib/rpc';
import { codexPetPlayback } from './codex-pet-sprite';
import { PetStill, type PetArtProps } from './PetArt';

export function CodexSpritePet({ petKey, motion, direction = 1, paused = false, reducedMotion = false }: PetArtProps & { petKey: string }) {
  const query = useQuery({
    queryKey: ['desktop-pet', 'asset', petKey],
    queryFn: () => getElectronAPI().loadCodexPet(petKey),
    staleTime: Infinity,
    retry: false,
  });
  const [url, setUrl] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!query.data) return;
    const next = URL.createObjectURL(new Blob([new Uint8Array(query.data.bytes)], { type: query.data.mimeType }));
    setUrl(next);
    return () => { URL.revokeObjectURL(next); setUrl(null); };
  }, [query.data]);
  useEffect(() => { setTick(0); }, [motion]);
  useEffect(() => {
    if (paused || reducedMotion || motion === 'held' || !query.data) return;
    const delay = codexPetPlayback(motion, tick, false, query.data, direction).intervalMs;
    if (!Number.isFinite(delay)) return;
    const timer = window.setTimeout(() => setTick((value) => value + 1), delay);
    return () => window.clearTimeout(timer);
  }, [paused, reducedMotion, motion, direction, query.data, tick]);
  if (!url || !query.data || query.isError) return <PetStill />;
  const { row, column } = codexPetPlayback(motion, tick, paused || reducedMotion, query.data, direction);
  const { width, height, columns, rows } = query.data.frame;
  return <span className="cairnling-art codex-pet-art" aria-hidden="true">
    <span className="codex-pet-frame" style={{ width: `${Math.min(100, width / height * 100)}%`,
      height: `${Math.min(100, height / width * 100)}%` }}>
      <img src={url} alt="" draggable={false} onError={() => setUrl(null)}
        style={{ width: `${columns * 100}%`, height: `${rows * 100}%`,
          left: `${-column * 100}%`, top: `${-row * 100}%` }} />
    </span>
  </span>;
}
