/**
 * Glossy vector icons for each kind of artifact: a page with a folded corner
 * (document), a checklist on a clipboard (plan), a slide on its stand
 * (slides), a poster, a dashboard window (react) and a browser with a code
 * mark (html).
 *
 * Drawn on a 48-unit grid. The body is a gradient from a light to a deep tint
 * of the kind's category colour (the theme's `--workspace-*` tokens, so light
 * and dark modes each get their tuned hue), details are white, and a gloss
 * highlight covers the top of the body. A soft glow in the same hue lifts the
 * icon off the surface.
 */

import { useId, type ReactNode } from 'react';
import type { ArtifactKind } from 'cairnly-runtime-bindings/types';

import { cn } from '@/lib/utils';
import { ARTIFACT_CATEGORY_COLORS } from './artifact-icons';
import { artifactCategory } from './artifact-kinds';

/** A rounded rectangle as a path, so a body can be both filled and glossed. */
function roundedRect(x: number, y: number, w: number, h: number, r: number): string {
  return `M${x + r} ${y}h${w - 2 * r}a${r} ${r} 0 0 1 ${r} ${r}v${h - 2 * r}a${r} ${r} 0 0 1 -${r} ${r}h-${w - 2 * r}a${r} ${r} 0 0 1 -${r} -${r}v-${h - 2 * r}a${r} ${r} 0 0 1 ${r} -${r}z`;
}

const WHITE = '#fff';

type Shape = {
  /** The main body: filled with the gradient and glossed. */
  body: string;
  /** Parts drawn behind the body (stands, clips), in the deep tint. */
  under?: (deep: string) => ReactNode;
  /** White details on top of the body. */
  details: (deep: string) => ReactNode;
};

const SHAPES: Record<ArtifactKind, Shape> = {
  document: {
    body: 'M13 5h15l9 9v25a4 4 0 0 1-4 4H13a4 4 0 0 1-4-4V9a4 4 0 0 1 4-4z',
    details: () => (
      <>
        <path d="M28 5v6a3 3 0 0 0 3 3h6z" fill={WHITE} fillOpacity={0.5} />
        <rect x="14" y="19" width="12" height="3" rx="1.5" fill={WHITE} fillOpacity={0.95} />
        <rect x="14" y="25" width="18" height="2" rx="1" fill={WHITE} fillOpacity={0.6} />
        <rect x="14" y="30" width="15" height="2" rx="1" fill={WHITE} fillOpacity={0.6} />
        <rect x="14" y="35" width="10" height="2" rx="1" fill={WHITE} fillOpacity={0.6} />
      </>
    ),
  },
  plan: {
    body: roundedRect(9, 8, 30, 35, 5),
    under: (deep) => <path d={roundedRect(17, 4, 14, 8, 3)} fill={deep} />,
    details: (deep) => (
      <>
        <rect x="19.5" y="6.5" width="9" height="2.5" rx="1.25" fill={WHITE} fillOpacity={0.55} />
        {[17, 25, 33].map((row, index) => (
          <g key={row}>
            <rect x="14" y={row} width="6" height="6" rx="1.6" fill={WHITE} fillOpacity={index < 2 ? 0.95 : 0.45} />
            {index < 2 && (
              <path
                d={`M15.6 ${row + 3.1}l1.5 1.5 2.9-3.1`}
                fill="none"
                stroke={deep}
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            )}
            <rect x="23" y={row + 2} width={index === 1 ? 9 : 12} height="2" rx="1" fill={WHITE} fillOpacity={0.7} />
          </g>
        ))}
      </>
    ),
  },
  slides: {
    body: roundedRect(5, 8, 38, 25, 4),
    under: (deep) => (
      <>
        <rect x="22.5" y="32" width="3" height="7" fill={deep} />
        <path d={roundedRect(15, 38.5, 18, 3, 1.5)} fill={deep} />
      </>
    ),
    details: () => (
      <>
        <rect x="10" y="12.5" width="15" height="2.5" rx="1.25" fill={WHITE} fillOpacity={0.95} />
        {[
          [10, 5],
          [15, 8],
          [20, 6],
          [25, 11],
          [30, 8],
        ].map(([x, height]) => (
          <rect
            key={x}
            x={x}
            y={29 - height!}
            width="3.5"
            height={height}
            rx="1"
            fill={WHITE}
            fillOpacity={x === 25 ? 0.95 : 0.6}
          />
        ))}
      </>
    ),
  },
  poster: {
    body: roundedRect(11, 4, 26, 40, 4),
    details: () => (
      <>
        <circle cx="29" cy="13" r="4" fill={WHITE} fillOpacity={0.9} />
        <path d="M11 33l8.5-9.5 6 6.5 4-4 7.5 7.5V40a4 4 0 0 1-4 4H15a4 4 0 0 1-4-4z" fill={WHITE} fillOpacity={0.3} />
        <rect x="15" y="37" width="13" height="2.5" rx="1.25" fill={WHITE} fillOpacity={0.95} />
      </>
    ),
  },
  react: {
    body: roundedRect(5, 7, 38, 34, 5),
    details: () => (
      <>
        {[10, 14, 18].map((cx) => (
          <circle key={cx} cx={cx} cy="12" r="1.4" fill={WHITE} fillOpacity={0.8} />
        ))}
        <rect x="5" y="16" width="38" height="1" fill={WHITE} fillOpacity={0.25} />
        <rect x="9" y="20.5" width="7" height="16.5" rx="2" fill={WHITE} fillOpacity={0.28} />
        {[
          [20, 6],
          [25, 10],
          [30, 8],
          [35, 14],
        ].map(([x, height]) => (
          <rect
            key={x}
            x={x}
            y={37 - height!}
            width="3.5"
            height={height}
            rx="1"
            fill={WHITE}
            fillOpacity={x === 35 ? 0.95 : 0.65}
          />
        ))}
      </>
    ),
  },
  html: {
    body: roundedRect(5, 7, 38, 34, 5),
    details: () => (
      <>
        <rect x="10" y="10.5" width="28" height="3.5" rx="1.75" fill={WHITE} fillOpacity={0.3} />
        <g fill="none" stroke={WHITE} strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round">
          <path d="M19 22l-5 5.5 5 5.5" strokeOpacity={0.95} />
          <path d="M29 22l5 5.5-5 5.5" strokeOpacity={0.95} />
          <path d="M26 20.5l-4 14" strokeOpacity={0.6} />
        </g>
      </>
    ),
  },
};

type ArtifactKindIconProps = {
  kind: ArtifactKind;
  className?: string;
  /** A soft shadow in the kind's colour; off where icons sit in dense lists. */
  glow?: boolean;
  /** Greyed out, for an artifact whose file is gone. */
  muted?: boolean;
};

export function ArtifactKindIcon({ kind, className, glow = true, muted = false }: ArtifactKindIconProps) {
  const id = useId().replace(/:/g, '');
  const hue = `var(${ARTIFACT_CATEGORY_COLORS[artifactCategory(kind)].hue})`;
  const base = muted ? 'var(--muted-foreground)' : `hsl(${hue})`;
  const light = `color-mix(in oklch, ${base}, white 38%)`;
  const deep = `color-mix(in oklch, ${base}, black 18%)`;
  const shape = SHAPES[kind];

  return (
    <svg
      viewBox="0 0 48 48"
      aria-hidden
      className={cn('shrink-0', className)}
      style={glow && !muted ? { filter: `drop-shadow(0 2px 3px hsl(${hue} / 0.35))` } : undefined}
    >
      <defs>
        <linearGradient id={`${id}-fill`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" style={{ stopColor: light }} />
          <stop offset="1" style={{ stopColor: deep }} />
        </linearGradient>
        <linearGradient id={`${id}-gloss`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor={WHITE} stopOpacity={0.55} />
          <stop offset="0.46" stopColor={WHITE} stopOpacity={0.12} />
          <stop offset="0.5" stopColor={WHITE} stopOpacity={0} />
        </linearGradient>
      </defs>
      {shape.under?.(deep)}
      <path d={shape.body} fill={`url(#${id}-fill)`} />
      {shape.details(deep)}
      <path d={shape.body} fill={`url(#${id}-gloss)`} />
      <path d={shape.body} fill="none" style={{ stroke: deep }} strokeOpacity={0.35} strokeWidth={0.75} />
    </svg>
  );
}

const TILE_SIZES = {
  sm: 'size-7 rounded-md [&>svg]:size-[18px]',
  md: 'size-9 rounded-lg [&>svg]:size-6',
  lg: 'size-11 rounded-xl [&>svg]:size-7',
} as const;

/**
 * The kind's icon on its own tile, tinted with the kind's colour: the app's
 * glossy icon tile (`cairnly-glossy-icon`), so the
 * Artifacts page, panel and cards read as one family with the rest of the app.
 */
export function ArtifactKindTile({
  kind,
  size = 'md',
  muted = false,
  className,
}: {
  kind: ArtifactKind;
  size?: keyof typeof TILE_SIZES;
  muted?: boolean;
  className?: string;
}) {
  return (
    <span
      aria-hidden
      className={cn(
        'cairnly-glossy-icon flex shrink-0 items-center justify-center',
        muted ? 'text-muted-foreground' : ARTIFACT_CATEGORY_COLORS[artifactCategory(kind)].text,
        TILE_SIZES[size],
        className,
      )}
    >
      <ArtifactKindIcon kind={kind} glow={false} muted={muted} />
    </span>
  );
}
