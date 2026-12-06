# Desktop theming: T3 Code's model

Status: implemented on `feat/desktop-t3-theming` (2026-10-21), ported from
pingdotgg/t3code @ `b5a226e4` (MIT). Supersedes
[desktop-theming-plan.md](desktop-theming-plan.md).

The desktop wears T3 Code's themes as T3 Code does:
- the same 60 colour roles, built-in themes and theme file format;
- the same selection rules, contrast slider and editor.

Theme files move between the two apps unchanged.

## Model

| Piece | Where | From T3 |
|---|---|---|
| Roles, built-ins (`t3-chat`, `grove`, `ocean`, `ember`, `iris`), T3 Code's unthemed light/dark | `renderer/src/lib/theme/palettes.ts` | `packages/shared/src/themePalettes.ts`, verbatim |
| Colour engine (culori, OKLCH canonical form, contrast solver, family edits, two-colour generator, custom library, file parse/serialise) | `lib/theme/palette.ts` | `apps/web/src/themePalette.ts`, Effect removed |
| Selection, mode, light/dark mix, contrast, Space theme, apply, boot cache | `lib/theme/store.ts` | `apps/web/src/hooks/useTheme.ts` |
| Token layers | `renderer/src/theme.css` | `apps/web/src/index.css`, verbatim blocks |
| Settings → Appearance, editor | `features/settings/components/theme/` | `ThemeSettings.tsx`, `ThemeEditorPanel.tsx` |
| Embedded-HTML variables | `lib/theme/html-render-theme.ts` | `packages/shared/src/htmlRender.ts` |

Built-ins keep this app's display names: T3 Code's palette shows as "Cairnly" and
T3 Chat as "Orchid". Their ids are T3's.

## Storage

Each value has its own localStorage key, so `index.html` can read them before the bundle
loads, and other windows follow through `storage` events:

| Key | Holds |
|---|---|
| `cairnly:theme` | the theme id, or `light`/`dark`/`system` for T3 Code's unthemed palette |
| `cairnly-desktop-theme-mode` | the appearance mode; pre-existing, and its values are T3's |
| `cairnly:theme-halves:v1` | the light/dark mix |
| `cairnly:themes:v1` | the custom library |
| `cairnly:appearance-contrast` | 50–200 |
| `cairnly:theme-boot:v1` | every variable the last apply set, with the selection it came from |

**Spaces.** A Space's `themeId` is stored in the main-process Space store. A Space
with a theme overrides the app's theme and mix; the mode stays the app's.

**Window chrome.** `nativeTheme.themeSource` and the window background follow the
renderer over IPC (`window:theme`). The last background is persisted, so a window
opens on the theme's colour.

## Tokens (Tailwind 4)

There are four layers, as in T3:

1. **Roles.** `--app-theme-<role>` is set on `<html>` only while a theme is selected
   (`data-theme-id`).
2. **Semantic tokens.** `--background`, `--primary` and the rest hold T3 Code's own palette
   by default and are remapped onto the roles under `html[data-theme-id]`.
3. **Contrast.** `--contrast-*` moves text and edges by `--appearance-contrast-*`.
4. **Tailwind colours.** `@theme inline` `--color-*` read layers 2 and 3.

Tokens are whole colours, so CSS uses `var(--background)`. Opacity modifiers
(`bg-primary/10`) compile to `color-mix`.

Three things live outside the themes, as in T3:
- success, info and the chart series;
- the Space identity hues and diff colours;
- glass opacity and chat width: T3's Interface settings, kept in the renderer
  preferences (`appearance`) and applied as `--glass-*` variables and
  `data-chat-width` (`lib/theme/appearance.ts`).

The sidebar grain was removed, as T3 has none.

## Settings page

The Settings page uses T3's layout (`features/settings/components/settings-layout.tsx`):
- a readable `max-w-4xl` column;
- sections whose small title sits over a card of hairline-divided rows;
- rows that carry a title, a description, their control and a reset button.

Appearance follows T3's AppearanceSettingsPanel:
- **Colors & themes:** the theme gallery and the light/dark mix.
- **Interface:** contrast, glass opacity, chat width, message layout, tool icons and language.
- **Typography:** the interface font and size, the monospace font and code size, each with a
  preview. Advanced adds the Chinese font and, on macOS, font smoothing.

Fonts stay Cairnly's bundled presets rather than T3's free-text families.

Every other page follows the same layout:
- **Groups and rows.** Titled groups of `SettingsRow`s, with page-wide actions
  (reset, refresh, add) in the group header.
- **Page names.** The breadcrumb names the page, so the old per-page headings are
  gone. `SectionHeading` survives only as a quiet description-and-actions line on
  pages with page-wide actions.
- **Cards.** `SettingsCard` (runtime, storage) wears the group surface.
- **Nav.** One flat list, as in T3: personal pages first, then integrations, then
  the machine and system pages.

**Search, as in T3.**
- Typing in the nav's search box swaps the list for matching settings.
- Choosing one opens its page; the row there scrolls to the centre, takes focus
  and pulses.
- `/` or Cmd/Ctrl+F focuses the box.
- The registry is `features/settings/lib/settings-search.ts`, keyed by each row's
  `searchId`. Titles are translation keys, so search matches the language on
  screen. `tests/settings-search.test.mts` checks every key exists in both
  locales.

## Components

The `ui/` primitives carry T3 Code's classes (`apps/web/src/components/ui`):
button, input, textarea, badge, switch, toggle, select, menu items and
separators, popover and tooltip transitions, and the dialog popup with its
nested-dialog step-back. Three deliberate differences:

- **Desktop density only.** T3 writes mobile-first pairs (`h-9 sm:h-8`,
  `text-base sm:text-sm`). A call site's `h-7` or `text-xs` would lose to the
  `sm:` class in any window this app opens (min width 800px), so each pair is
  folded to its `sm:` value.
- **One element for inputs.** T3 wraps `<input>`/`<textarea>` in a styled
  span; call sites here size and pad the input itself, so the frame classes
  (`INPUT_FRAME_CLASS`) stay on the element.
- **Button keeps `type` alone**, so a Button in a form still submits it, and
  dialogs keep their own padding because this app's dialogs lay out their own
  header, body and footer instead of T3's DialogHeader/DialogPanel slots.

Tabs and cards have no T3 counterpart and keep their shadcn shape.

## Migrating earlier preferences

The old pair model is read once, guarded by `cairnly:theme-migrated:v1`:

- **T3 presets.** The T3 Code pairing maps to the unthemed palette; the T3 Chat, Grove,
  Ocean, Ember and Iris pairings map to those themes.
- **Retired pairings.** The 14 Cairnly pairings (Graphite, Nord, Solarized, …) map to the
  default.
- **Picked colours.** These become a theme made by T3's two-colour generator, "My theme".
- **Spaces.** A Space without a `themeId` is resolved the same way at runtime, until it
  picks a theme.

## Code and diagrams

- **Chat code.** Shiki highlights chat code with `pierre-light`/`pierre-dark`, as diffs
  already are. Under a selected theme, code blocks sit on `--code-background`.
- **Mermaid, Monaco and xterm.** They resolve the tokens to concrete colours. xterm uses
  T3's terminal roles.
- **ChatWebview.** The hosted web client still completes `hsl(var(--x))`, so the webview
  sends it `H S% L%` triplets.

## Tests

- `tests/theme-model.test.mts`: roles, AA contrast of every built-in, file round-trip,
  resolution.
- `tests/theme-migration.test.mts`: legacy pairs, Spaces, the editor model.
- `tests/appearance-theme-section.test.mts`: the rendered Appearance section.
