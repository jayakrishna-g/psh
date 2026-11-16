import type { ThemeAppearance, ThemeColors, ThemeDefinition } from '@/lib/theme/palettes';
import { getStandardThemeColors, getThemeColorsForMode } from '@/lib/theme/palette';

/**
 * A theme's window in miniature, one half per appearance it has (T3 Code's
 * ThemeWireframe): sidebar, canvas, a message, the composer and its action
 * colour, painted from the theme's own roles so it shows the same whatever
 * theme the app is wearing.
 */
export function ThemePreview({
  definition,
  appearance: only,
}: {
  definition: ThemeDefinition | null;
  /** Draw just this appearance's half, full width (a gallery showing one mode). */
  appearance?: ThemeAppearance;
}) {
  const halves = (only ? [only] : (['light', 'dark'] as const))
    .map((appearance) => [appearance, colorsOf(definition, appearance)] as const)
    .filter((entry): entry is readonly [ThemeAppearance, ThemeColors] => entry[1] !== null);
  return (
    <span className="flex h-20 w-full border-b border-border" aria-hidden>
      {halves.map(([appearance, colors]) => <Wireframe key={appearance} colors={colors} />)}
    </span>
  );
}

function colorsOf(definition: ThemeDefinition | null, appearance: ThemeAppearance): ThemeColors | null {
  return definition ? getThemeColorsForMode(definition, appearance) : getStandardThemeColors(appearance);
}

function Wireframe({ colors }: { colors: ThemeColors }) {
  return (
    <span className="flex min-w-0 flex-1" style={{ backgroundColor: colors.canvas }}>
      <span className="flex w-1/4 flex-col gap-1 p-1.5" style={{ backgroundColor: colors.sidebar, borderRight: `1px solid ${colors.sidebarBorder}` }}>
        <span className="h-1 w-3/4 rounded-full" style={{ backgroundColor: colors.sidebarForeground, opacity: 0.7 }} />
        <span className="h-1.5 w-full rounded-sm" style={{ backgroundColor: colors.sidebarRowSelected }} />
        <span className="h-1 w-2/3 rounded-full" style={{ backgroundColor: colors.sidebarMutedForeground, opacity: 0.6 }} />
      </span>
      <span className="flex min-w-0 flex-1 flex-col justify-between gap-1 p-2">
        <span className="ml-auto h-2.5 w-1/2 rounded-md" style={{ backgroundColor: colors.messageSurface }} />
        <span className="flex flex-col gap-1">
          <span className="h-1 w-5/6 rounded-full" style={{ backgroundColor: colors.text, opacity: 0.8 }} />
          <span className="h-1 w-2/3 rounded-full" style={{ backgroundColor: colors.mutedForeground, opacity: 0.8 }} />
        </span>
        <span className="flex h-3.5 items-center justify-end rounded-md px-0.5" style={{ backgroundColor: colors.surface, border: `1px solid ${colors.border}` }}>
          <span className="size-2.5 rounded-full" style={{ backgroundColor: colors.messageAction }} />
        </span>
      </span>
    </span>
  );
}
