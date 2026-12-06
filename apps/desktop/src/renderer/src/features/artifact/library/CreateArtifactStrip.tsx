/**
 * "Start something new": one tile per kind of artifact people make, each a
 * small sketch of what it makes (a page, a slide, a poster, a dashboard) in
 * the kind's theme colour on a tinted glossy tile, its name beneath.
 */

import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';
import { ARTIFACT_CATEGORY_COLORS } from '../artifact-icons';
import { ArtifactKindSketch } from '../ArtifactKindSketch';
import { ARTIFACT_CATEGORY_ORDER, type ArtifactCategory } from '../artifact-kinds';
import { LibraryGroupHeading } from './LibraryGroupHeading';

export function CreateArtifactStrip({ onCreate }: { onCreate: (category: ArtifactCategory) => void }) {
  const { t } = useTranslation('chat');
  return (
    <section aria-labelledby="artifact-create-title" className="flex flex-col gap-3">
      <LibraryGroupHeading id="artifact-create-title" title={t('artifacts_create_heading')} />
      <div className="grid grid-cols-[repeat(auto-fill,minmax(9.5rem,11rem))] gap-x-4 gap-y-5">
        {ARTIFACT_CATEGORY_ORDER.map((category) => (
          <button
            key={category}
            type="button"
            onClick={() => onCreate(category)}
            title={t(`artifact_category_${category}_hint`)}
            className="group flex min-w-0 flex-col gap-2 rounded-xl text-left focus-visible:outline-hidden"
          >
            <span
              className={cn(
                'cairnly-glossy-card relative block aspect-3/2 w-full overflow-hidden rounded-xl border group-hover:-translate-y-0.5 group-focus-visible:ring-2 group-focus-visible:ring-ring motion-reduce:group-hover:translate-y-0',
                ARTIFACT_CATEGORY_COLORS[category].text,
              )}
            >
              <span
                aria-hidden
                className="absolute inset-0"
                style={{
                  background:
                    'linear-gradient(160deg, color-mix(in srgb, currentColor 22%, transparent), color-mix(in srgb, currentColor 6%, transparent) 70%)',
                }}
              />
              <ArtifactKindSketch
                category={category}
                className="absolute inset-0 m-auto h-[82%] w-[82%] transition-transform duration-300 group-hover:scale-[1.04] motion-reduce:transition-none motion-reduce:group-hover:scale-100"
              />
            </span>
            <span className="truncate px-0.5 text-sm font-medium text-foreground">{t(`artifact_category_${category}`)}</span>
          </button>
        ))}
      </div>
    </section>
  );
}
