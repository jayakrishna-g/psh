/**
 * What each kind of artifact looks like, sketched in the kind's colour: a
 * page, a slide, a poster, a dashboard. Drawn in `currentColor`, so every
 * theme gets its own tuned hue. The Artifacts page's create tiles and the
 * building state of an artifact being made both use it.
 */

import { useId, type ReactNode } from 'react';

import { cn } from '@/lib/utils';
import type { ArtifactCategory } from './artifact-kinds';

/** Surfaces, strong details and soft details of a sketch, as opacities of the kind's colour. */
const SURFACE = { fill: 'currentColor', fillOpacity: 0.16, stroke: 'currentColor', strokeOpacity: 0.32, strokeWidth: 1 };
const STRONG = { fill: 'currentColor', fillOpacity: 0.9 };
const SOFT = { fill: 'currentColor', fillOpacity: 0.45 };

/** Each sketch, given an id unique to its drawing (for the poster's clip path). */
const SKETCHES: Record<ArtifactCategory, (id: string) => ReactNode> = {
  docs: () => (
    <>
      <rect x="38" y="7" width="44" height="66" rx="4" {...SURFACE} />
      <rect x="45" y="15" width="20" height="4" rx="2" {...STRONG} />
      <rect x="45" y="25" width="30" height="2.5" rx="1.25" {...SOFT} />
      <rect x="45" y="31" width="26" height="2.5" rx="1.25" {...SOFT} />
      <rect x="45" y="37" width="30" height="2.5" rx="1.25" {...SOFT} />
      <rect x="45" y="43" width="22" height="2.5" rx="1.25" {...SOFT} />
      <circle cx="46.5" cy="53" r="2" {...STRONG} />
      <rect x="51" y="51.75" width="20" height="2.5" rx="1.25" {...SOFT} />
      <circle cx="46.5" cy="60" r="2" {...SOFT} />
      <rect x="51" y="58.75" width="16" height="2.5" rx="1.25" {...SOFT} />
    </>
  ),
  slides: () => (
    <>
      <rect x="16" y="15" width="88" height="50" rx="5" {...SURFACE} />
      <rect x="25" y="25" width="38" height="5" rx="2.5" {...STRONG} />
      <rect x="25" y="36" width="30" height="3" rx="1.5" {...SOFT} />
      <rect x="25" y="43" width="24" height="3" rx="1.5" {...SOFT} />
      <rect x="72" y="29" width="23" height="26" rx="3" fill="currentColor" fillOpacity={0.7} />
    </>
  ),
  posters: (id) => (
    <>
      <clipPath id={id}>
        <rect x="39" y="6" width="42" height="68" rx="4" />
      </clipPath>
      <rect x="39" y="6" width="42" height="68" rx="4" {...SURFACE} />
      <circle cx="78" cy="14" r="14" fill="currentColor" fillOpacity={0.6} clipPath={`url(#${id})`} />
      <rect x="45" y="38" width="26" height="6" rx="2" {...STRONG} />
      <rect x="45" y="47" width="18" height="6" rx="2" {...STRONG} />
      <rect x="45" y="62" width="22" height="2.5" rx="1.25" {...SOFT} />
    </>
  ),
  web: () => (
    <>
      <rect x="14" y="11" width="92" height="58" rx="6" {...SURFACE} />
      <circle cx="21" cy="18" r="1.6" {...SOFT} />
      <circle cx="26.5" cy="18" r="1.6" {...SOFT} />
      <circle cx="32" cy="18" r="1.6" {...SOFT} />
      <rect x="28" y="47" width="11" height="14" rx="2.5" fill="currentColor" fillOpacity={0.55} />
      <rect x="44" y="37" width="11" height="24" rx="2.5" fill="currentColor" fillOpacity={0.7} />
      <rect x="60" y="27" width="11" height="34" rx="2.5" {...STRONG} />
      <rect x="76" y="42" width="11" height="19" rx="2.5" fill="currentColor" fillOpacity={0.55} />
    </>
  ),
};

/** What a kind of artifact looks like, sketched in its colour. */
export function ArtifactKindSketch({ category, className }: { category: ArtifactCategory; className?: string }) {
  const id = useId();
  return (
    <svg viewBox="0 0 120 80" aria-hidden className={cn('shrink-0', className)}>
      {SKETCHES[category](id)}
    </svg>
  );
}
