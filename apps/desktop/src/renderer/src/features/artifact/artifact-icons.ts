import type { ArtifactKind } from 'cairnly-runtime-bindings/types';

import type { ArtifactCategory } from './artifact-kinds';

/** `chat` namespace key naming each kind. */
export const ARTIFACT_KIND_LABEL_KEYS: Record<ArtifactKind, string> = {
  document: 'artifact_kind_document',
  html: 'artifact_kind_html',
  react: 'artifact_kind_react',
  slides: 'artifact_kind_slides',
  poster: 'artifact_kind_poster',
  plan: 'artifact_kind_plan',
};

/**
 * Each category's colour, from the theme's categorical palette (the
 * `workspace-*` tokens, tuned separately for light and dark), so the page
 * follows the app's look in every theme. Literal class names so Tailwind's
 * scanner keeps them.
 */
export type ArtifactCategoryColors = {
  /** Glyphs and small marks. */
  text: string;
  /** Soft tile behind a glyph. */
  tile: string;
  /** A wash for larger areas (illustrations, empty previews). */
  wash: string;
  /** Solid fills in miniature illustrations. */
  fill: string;
  /** The CSS variable holding the hue (HSL channels), for SVG gradients and glows. */
  hue: string;
};

export const ARTIFACT_CATEGORY_COLORS: Record<ArtifactCategory, ArtifactCategoryColors> = {
  docs: { text: 'text-workspace-blue', tile: 'bg-workspace-blue/15', wash: 'bg-workspace-blue/5', fill: 'bg-workspace-blue', hue: '--workspace-blue' },
  slides: { text: 'text-workspace-orange', tile: 'bg-workspace-orange/15', wash: 'bg-workspace-orange/5', fill: 'bg-workspace-orange', hue: '--workspace-orange' },
  posters: { text: 'text-workspace-pink', tile: 'bg-workspace-pink/15', wash: 'bg-workspace-pink/5', fill: 'bg-workspace-pink', hue: '--workspace-pink' },
  web: { text: 'text-workspace-teal', tile: 'bg-workspace-teal/15', wash: 'bg-workspace-teal/5', fill: 'bg-workspace-teal', hue: '--workspace-teal' },
};
