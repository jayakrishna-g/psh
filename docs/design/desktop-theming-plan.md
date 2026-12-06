# Desktop theming: improvements and remaining work

> **Superseded** (2026-10-21) by [desktop-t3-theming.md](desktop-t3-theming.md):
> the two-colour model below was replaced by T3 Code's theme model. Kept as
> the record of what came before and why.

Status: phases 1–5 implemented and verified in the running desktop app (2026-09-17/18 on `feat/ui-improvement`, based on `90ff95e69`), then revised on 2026-09-18 by §10 — the shell gradient was retired again in favour of a user-owned main-area color, and the picker moved to `react-colorful`; §12 moved the main area onto Material 3 roles, and §13 (2026-09-29) keeps an untouched window's main area as it always was, and §14 (2026-09-29) puts every main area on one depth ladder colored in OKLCH, §15 simplifies the Appearance panel around a live preview, §16 re-curates the pairings, §17 replaces the per-mode intensities with one sidebar strength, §18 (2026-10-06) deepens the dark sidebar and makes its depth a setting, §19 (2026-10-06) swaps `react-colorful` for the app's own picker and lets Intensity set the main area's strength too, and §20 (2026-10-06) simplifies the whole panel after Arc and Zen, superseding §17's and §18's sidebar curves. Per-workspace theming remains proposed, not built.

This document records the theming work that landed, the evidence that it works, the deliberate reversals it contains, and what is left to reach Arc's level. It supersedes the earlier planning-only revision of this file.

The goal was an appearance system that reads the same at home in light and dark, restores the Arc-style expressive controls the shell was designed around (gradient, texture), and removes the second theme system that made the first hard to change safely.

## 1. What the system looked like before

Two independent systems wrote the same CSS custom properties.

| | `lib/themes.ts` | `lib/app-chrome-theme.ts` |
| --- | --- | --- |
| Role | Legacy preset system: 15 tweakcn palettes | The Arc-style chrome palette; owns live appearance |
| Applied by | `initTheme()` at boot | `AppChromeThemeBridge`, and the Settings controls |
| Owned | `light`/`dark` class, `--success/warning/info` bridge tokens | ~40 semantic tokens, `--app-chrome-accent`, grain |

The bridge ran **after** `initTheme()` and overwrote every semantic token, so `THEME_PRESETS` and `applyPreset()` were unreachable — `applyCurrent()` hardcoded the `cairnly` preset, and no module outside `lib/themes.ts` imported the presets. Roughly 1,120 lines of preset data shipped that no user could select.

## 2. The light/dark tint asymmetry

Reported symptom: in light mode the main area was visibly tinted with the theme color; in dark mode it was not.

Measured from rendered pixels with the default accent, before any change:

| Surface | Light | Dark |
| --- | --- | --- |
| Main area (empty) | `rgb(252,252,252)` — hue 198, **7% sat** | `rgb(15,15,15)` — hue 198, **4% sat** |
| Shell / sidebar | `rgb(204,226,236)` | `rgb(54,66,71)` |

Dark *was* tinted — the hue was preserved — but at lightness 5% a 4% saturation delta sits below the perceptual threshold. The cause was a single derivation:

```ts
const surfaceSaturation = clamp(source.s * 0.14, 2, 14);
```

`source.s` had already been scaled by the per-mode intensity, and the defaults were asymmetric in a way that looks unintentional: `colorIntensityLight: 60` against `colorIntensityDark: 12`. Light landed near the clamp ceiling, dark on the floor.

**Fix.** A per-mode tint table: light keeps its original factor and bounds unchanged; dark gets its own.

```ts
const SURFACE_TINT = {
  light: { factor: 0.14, min: 2, max: 14 },
  dark:  { factor: 0.3,  min: 5, max: 16 },
};
```

Resulting surface saturation, old → new:

| Accent | Light | Dark |
| --- | --- | --- |
| default blue `#66C2E9` | 7.5 → **7.5** | 3.8 → **8.2** |
| rose `#d77a9f` | 5.4 → **5.4** | 2.8 → **5.9** |
| mint `#45c995` | 5.5 → **5.5** | 2.8 → **6.0** |
| graphite `#6f7483` | 2 → **2** | 2 → **5** |

Light is byte-identical in every case — light was never the problem, so it was left alone. A large dark factor is needed because the accent's saturation is scaled by intensity *before* this step, and dark normally runs at a much lower intensity. The modest floor lifts saturated accents into visibility without forcing a strong wash onto a deliberately desaturated theme.

An earlier attempt used `clamp(source.s * 0.2, 9, 18)` for dark. It was rejected: it pushed light to 14% and dark to 18%, so dark out-tinted light and light changed more than asked.

## 3. Gradient support (restored)

> **Superseded by §10.** The gradient was retired again on 2026-09-18: `accentSecondary`
> became the main-area color, and the shell paints one flat color. Kept here as the
> record of how the two-stop derivation worked and why it was removed.

Gradient and grain-texture support had been **removed deliberately** — along with test assertions pinning their absence, under the test name *"the application shell owns one solid chrome color and one coarse grain layer"*. The author confirmed the removal was theirs and asked for it back, so the plan treats those assertions as a specification to rewrite with intent rather than an obstacle.

**Derivation.** `shellBackgroundColors()` previously returned `[primary, primary]`, collapsing the two-color path. It now derives a second stop from `accentSecondary`:

```ts
const secondary = shellColor(parseHexHsl(secondarySource), intensity, mode);
return [primary, secondary];
```

**Paint.** The shell keeps a solid `background-color` and adds a two-stop gradient only when the theme is a gradient:

```css
:root[data-app-chrome-theme='gradient'] .cairnly-app-shell {
  background-image: linear-gradient(160deg, var(--app-shell-primary) 0%, var(--app-shell-secondary) 100%);
}
```

Both accent tokens already existed and already fed the composer halo, so the halo follows the gradient automatically.

**Auto-seed.** Choosing "Gradient" while both stops are still equal now seeds a harmoniously rotated second stop, so the choice always produces a visible gradient instead of silently painting one color — which is how Arc's `+` behaves.

## 4. Grain texture and opacity (restored)

- Three selectable textures (`fine`, `balanced`, `coarse`), each its own single-pass SVG noise with a distinct `baseFrequency` and tile size, all sharing the same alpha ceiling so the opacity slider means the same thing for every texture.
- The opacity slider is live again; the effect that forced `GRAIN_OPACITY = 100` is gone.
- The active texture is selected by `data-sidebar-grain-texture` on the root.

## 5. Color picker and presets

> **Partly superseded by §10.** The gradient gallery, the gradient preview and
> "Surprise me" went with the gradient. Harmony suggestions and the precise hue
> rotation remain — the suggestions now seed the *main-area* color. The popover
> picker itself was replaced by an inline `react-colorful` field.

- **Curated gradient gallery** — six named two-stop presets (Dusk, Aurora, Sunset, Seafoam, Ember, Nebula). Each pair is chosen so the hues are already related, so a gradient reads as one intentional color. Every stop is mid-saturation and mid-lightness, which is what lets the shell derivation normalize both into a legible shell in either mode.
- **Harmony suggestions** — Analogous / Complement / Triadic, computed by rotating the accent's hue while preserving saturation and lightness. This is the useful idea from the 21st.dev Arc-like picker; a canvas hue wheel was rejected because it would lose hex precision and keyboard access, and the existing Radix-slider field already covers area selection accessibly.
- **Gradient preview** — the picker shows a live `accent → candidate` swatch so the second stop is judged in context.
- **Surprise me** — one-click random accent paired with a hue-rotated second stop.
- **Hue rotation precision** — rotation originally went through `hexToHslComponents`, which rounds to integers, so `rotateHueHex(x, 0)` was not identity (`#59a9cb` → `#58a8ca`) and lightness drifted. A full-precision hex→HSL path was added; rotation now round-trips exactly.

## 6. One theme system (cleanup)

`lib/themes.ts` went from ~1,261 lines to 142 by deleting the unreachable preset path: `THEME_PRESETS`, `applyStyles`, `applyPreset`, `getPresetBySlug`, `getSavedPresetSlug`, `savePresetSlug`, the preset-default-version migration, and the now-unused `APPLIED_TOKENS` / `BRIDGE` / dark-tint helpers.

`lib/themes.ts` now owns only what is still used: the `light`/`dark` root class, mode storage, `resolveMode`, the system-mode subscription, `initTheme`, and the `APP_COLOR_MODE_APPLIED_EVENT` contract. All appearance tokens are owned by `app-chrome-theme.ts`, so there is exactly one writer — previously a change to one could be silently overwritten by the other, which is precisely what made the tint fix easy to get wrong.

## 7. Verification

**Unit / contract tests.** `tests/app-chrome-theme.test.mts` and `tests/customization-settings.test.mts` — 14 passing, including new coverage for gradient preset validity, both-stop matching, surprise-me contrast safety, and hue-rotation invariance. The assertions that pinned the removals were rewritten to protect the restored contract.

Contrast is now asserted across *both* gradient stops, not just the primary: `appShellPalette().foreground` holds ≥7:1 and `mutedForeground` ≥4.5:1 for every preset and intensity in both modes. Because `surprise-me` can be applied blindly, it is property-tested over many iterations against those floors.

**Live app, both modes.** Verified against the running dev stack over CDP by booting the app with the preference and reading computed styles.

Gradient shell, dark:

```
shell  linear-gradient(160deg, rgb(48,74,71) 0%, rgb(56,48,90) 100%)
stops  172 21% 24%  →  252 31% 27%
--background 172 9% 5%
```

Gradient shell, light:

```
shell  linear-gradient(160deg, rgb(205,234,230) 0%, rgb(213,205,243) 100%)
stops  172 41% 86%  →  252 62% 88%
--background 172 7% 99%   (main surface stays near-white)
```

Both modes paint a real two-stop gradient with distinct stops, and the main content surface keeps its subtle accent tint rather than picking up the full shell chroma.

**Regression check.** Full desktop suites run before and after; failure *sets* compared (not counts), per the repo's pre-existing-failure baseline. No new failures. One test (`window themes accept safe colors and reject arbitrary CSS`) was a genuine regression from loosening the normalizer; it was updated to the restored contract, and the normalizer's now-unreachable fallback branch was removed once the top-level guard was confirmed to reject an invalid second stop outright.

## 8. Deliberate reversals

Restoring gradient and grain controls and re-opening `accentSecondary` reverses a decision from `fc4a3761e`. The corresponding assertions in `tests/app-chrome-theme.test.mts` and `tests/customization-settings.test.mts` were rewritten to specify the new contract. `normalizeAppChromeThemePreference` no longer collapses `accentSecondary` to `accent`, no longer forces `style: 'solid'`, and no longer forces the grain texture/opacity to `coarse`/`100`. The top-level color guard remains all-or-nothing: a corrupt payload is rejected outright rather than partially trusted.

## 9. Dark chrome presence, and the simplified panel

Two follow-ups after the first pass, both driven by what the running app actually looked like.

### A theme must survive the intensity slider at 0

With `colorIntensityDark: 0` the shell collapsed to `172 4% 28%` / `252 6% 30%` — a 65%-saturated teal flattened to **4%**, rendering as `rgb(69,74,73) → rgb(74,72,81)`. Dark mode was flat neutral charcoal and both gradient stops were ~5 units apart, i.e. invisible. The cause was the `0.06` floor in `shellColor`:

```ts
s: clamp(source.s * (0.06 + intensity * 0.94), 0, …)
```

A slider at 0 should mean "quiet", not "no theme". The floor is now per-mode (`light: 0.06`, `dark: 0.22`), still multiplied by the accent's *own* saturation so a desaturated accent such as Graphite still resolves to grey rather than gaining invented chroma. Light is arithmetically unchanged (`1 − 0.06 = 0.94`).

Resulting stop saturation at the same settings:

| Theme | Light | Dark |
| --- | --- | --- |
| teal→violet, intensity 0 | 41.2 → **41.2** | 4.0 → **14.5** (stop 2: 22.0) |
| default blue, intensity 12 | 46.7 → **46.7** | 12.9 → **23.5** |
| graphite, intensity 27 | 5.2 → **5.2** | 2.6 → **3.6** (stays grey) |

Rendered dark shell is now `rgb(61,82,79) → rgb(66,60,93)`: a visible teal→violet gradient, a 22-unit green delta between stops.

### Depth now respects the contrast floor

Raising the floor exposed a latent hole in the contrast solver. It only chooses white or near-black text, but luminous hues (yellow, yellow-green) carry far more luminance than their HSL lightness suggests — `#7b5cff` hue-rotated to `#e0ff5c` at dark lightness 29% has luminance 0.11, leaving white text at **6.58:1**, under the 7:1 bar. Neither candidate colour could clear it.

Depth is ours to choose, so `shellBackgroundColors` now moves both stops together until the chosen foreground clears the floor, with a 0.15 margin because `appShellPalette` serializes integer HSL triples and solving to exactly 7 re-parses as 6.999. The three-stop case (`surprise-me`) is property-tested against this.

### The Appearance panel

The panel had grown to nine stacked rows, three of them colour controls (`Color`, `Color style`, `Gradients`) plus a separate `Secondary` row, with `Grainy background`, `Texture` and `Grain strength` as three peers even though the latter two only apply when grain is on. It is now six, with progressive disclosure:

| Before | After |
| --- | --- |
| Color (8 solids) | **Color** — one gallery: 8 solids + 6 gradients + shuffle + custom `+` |
| Color style (Solid \| Gradient) | *(merged into Color style row below)* |
| Gradients (6 + shuffle) | — |
| Secondary (shown when gradient) | **Color style** — toggle + second-colour swatch |
| Color intensity (light, dark) | Color intensity (unchanged) |
| Grainy background (switch) | **Grainy background** (switch) |
| Texture (3) | ↳ nested, only when grain is on |
| Grain strength (slider) | ↳ nested, only when grain is on |
| Reset appearance | Reset appearance (unchanged) |

Presets moved out of the 40%-width label/value column into a full-width row so all fifteen affordances fit on one line; the `+` previously wrapped onto a line of its own. Verified in the DOM: the custom picker, the last gradient swatch and the shuffle button all report `top: 245`.

## 10. One color for the shell, one for the main area

Requested after seeing the restored gradient in the running app: drop it, make the picker friendlier, and let the user own the color of the main area.

### The gradient is gone

`style` and `accentSecondary` are no longer preferences. The shell paints one flat color:

```css
.cairnly-app-shell { background-color: var(--app-shell-primary); }
```

`data-app-chrome-theme`, `--app-chrome-accent-secondary`, `--app-shell-secondary` and `--shell-chrome-raised` are deleted. The composer halo's far ring now mixes the same shell color at 24% rather than interpolating toward a second one. The contrast-preserving depth clamp from §9 survives — single-stop now, and still needed, because a luminous hue such as yellow still misses the 7:1 floor at its derived lightness.

### The main area is its own color

`AppChromeThemePreference.surface: string | null` paints the work area. `null` means *derived from the accent*, which is what every theme did before, so an untouched window is unchanged: every token that used to read the accent still reads it when `surface` is null. A test pins the equivalence (`surface: null` ≡ `surface: accent`, both modes) so the default look cannot drift silently.

Token ownership after the split:

| Follows `accent` — shell and identity | Follows `surface` — main area |
| --- | --- |
| `sidebar*`, `primary`, `ring`, `accent`, `accent-foreground`, `chart-*`, `scrollbar-thumb*`, `shadow-color` | `background`, `card`, `popover`, `muted`, `secondary`, `border`, `input`, and their `-foreground` partners |

Buttons, links, rings and charts stay on the accent deliberately: they are the app's identity and they appear in *both* halves of the window, so binding them to the main-area color would repaint sidebar controls too. Scrollbars stay on the accent for the same shared-surface reason. Both colors go through the same intensity scaling, so one slider means the same thing in both halves, and a deliberately desaturated custom color stays desaturated instead of being lifted to a floor.

Migration: a record with no `surface` key inherits its legacy `accentSecondary` when that differed from the accent — the user had chosen two colors on purpose, and that choice now paints the main area instead of a gradient stop. An equal pair maps to `null`, because that was just "solid". An explicit `surface: null` (the Auto button) always wins over legacy data; a test covers all three cases.

### The wash must be perceptible

The first cut derived the main area from a fixed HSL saturation. That double-counted HSL's own compression: chroma is scaled by `1 - |2L - 1|`, so at 95% lightness a "13% saturated" color is a ~2-unit RGB spread — arithmetically tinted, visually plain white. In the running app a chosen main-area color was indistinguishable from white, exactly as reported.

The surface is now specified by the **chroma it should actually carry**, and the saturation is solved from that chroma at each layer's own lightness. Every layer is placed relative to the canvas (light 95, dark 9) and re-solves independently, because one saturation number yields very different color at 95% and 99% lightness — which is why a naive shared value left cards pure white.

```ts
const SURFACE_CHROMA = {
  light: { boost: 2.2, min: 18, max: 80, intensityFloor: 0.55 },
  dark:  { boost: 2.0, min: 16, max: 70, intensityFloor: 0.6 },
};
```

Chroma scales with the source's own saturation, so Graphite still resolves near-neutral, and it keeps a floor: the intensity slider means *how strong*, not *whether at all*, so a picked main-area color does not vanish at 0 — the same failure the shell floor already fixes.

Result with the reported pair (`#45C995` shell, `#B96B8A` main area), light mode:

| Token | Before | After | Rendered |
| --- | --- | --- | --- |
| `--background` | `336 13% 97%` | `336 46% 95%` | `rgb(248,236,241)` |
| `--card` | `336 10% 100%` | `336 100% 99%` | `rgb(255,250,252)` |
| `--muted` | `336 10% 95%` | `336 30% 92%` | `rgb(241,228,233)` |

The tinted surface also broke a fixed-lightness assumption in muted text: a pale rose and a pale yellow sit at the same lightness but very different luminance, so `muted-foreground` is now solved toward its background until it clears 4.65:1 against *both* the canvas and the card. The contrast sweep asserts ≥7:1 body and ≥4.5:1 muted over every preset, every curated pair, and a spread of hand-picked hues in both modes at three intensities.

### Curated pairings (2colors.colorion.co)

The reference for choosing the second color is the hand-picked two-color gallery at 2colors.colorion.co: balanced pairs presented as left/right compositions with copy-ready hex. `APP_CHROME_PAIR_PRESETS` adapts thirty of those pairs as `{ shell, surface }`; the panel renders them as split-circle swatches (left half shell, right half surface) in a `Color pairings` row, one click applies both, and a shuffle button applies a random pair. Because the main-area color is normalized per appearance mode, what transfers from a pair is the *hue relationship*, which is what makes those compositions read well in either mode. `matchingAppChromePairPreset` reports the selected pair only when both colors line up exactly, so hand edits deselect the gallery rather than mislabeling it.

### Picker

`ArcColorPicker` — a popover with a hand-rolled saturation field over a Radix slider — is replaced by `ThemeColorPicker`: an inline `react-colorful` field (saturation/brightness area, hue strip, hex input) plus the app's own quick choices in a `footer` slot. `react-colorful` brings the interaction model: pointer capture, arrow-key sliders, ARIA roles. The wrapper only re-proportions it, using two-class selectors because the library injects its stylesheet at runtime — after `globals.css`, so specificity rather than order has to win. (§19 later replaced `react-colorful` with the app's own picker.)

The preview/commit split is preserved: `onChange` paints tokens live, `onChangeEnd` writes the preference, so a drag never hammers localStorage.

### Panel

| Before | After |
| --- | --- |
| Color — 8 solids + 6 gradients + shuffle + custom `+` | **Color pairings** — 30 split-swatch curated pairs + shuffle |
| Color style — Solid \| Gradient + second-color swatch | **Color** — inline picker + 8 presets ("paints the sidebar and window frame") |
| — | **Main area color** — inline picker + Auto + harmony chips |
| Color intensity / Grain / Reset appearance | unchanged |

The two pickers sit side by side (`sm:grid-cols-2`) so the relationship between shell and main area is visible while either one is being edited, and each carries its own label and description rather than sharing one ambiguous "Color" heading.

## 11. Remaining work

**Per-workspace (Arc Space) theming** — the single largest remaining difference from Arc. Each Space carries its own theme, so the sidebar identifies where you are. Proposed shape:

- A `workspaceThemes: Record<workspaceId, { accent, surface }>` map in the renderer preferences store. The theme is a renderer-owned UI preference, not runtime state, so `docs/architecture/desktop-state-ownership.md` permits this without an IPC change.
- `AppChromeThemeBridge` resolves the active workspace's override and falls back to the global theme, so a workspace without a theme looks exactly as it does today.
- Settings gains a per-workspace section; the existing section becomes the default.

It was intentionally not started here: it needs a persisted per-workspace identity, a sidebar affordance, and a decision about which surfaces follow the active workspace, and shipping it half-done would be worse than leaving the current global theme.

**Smaller candidates**

- Shell vibrancy / translucency (`backdrop-filter`). The shell comment forbids it, and §10 leaves the shell a single flat color, so this would be a deliberate reversal rather than a side effect.
- Per-Space textures, if per-workspace theming lands.
- A theme-follows-content option (derive the accent from the active workspace or page), which is the other half of Arc's Spaces idea.

## 12. Material 3 color system (current model)

Reported after the wash fix: the UI's color combinations looked wrong, and picking black
(or any grey) as the main-area color still produced a reddish tint — every neutral pair
rendered pink-grey. Requested direction: "use a pattern, Material 3 like"; neutral picks
must render pure grey, matching the mode; re-curate the pairs calmer.

### Root cause: invented chroma

An achromatic color has no hue, but HSL encodes it as hue 0 — red. The derivation then
*forced* chroma through minimum clamps (`clamp(saturation * boost, 18, 80)`,
`clamp(source.s * 0.5, 8, 48)`, …), so black, white and grey gained red simply by passing
through the pipeline. Several curated pairs had near-neutral surfaces, so the gallery read
pink-grey overall.

### The model now: M3 tonal palettes and role tones

`app-chrome-theme.ts` follows the Material Design 3 color system with Google's own color
math (`@material/material-color-utilities`, HCT). Every role is a *tone* on a tonal
palette built from one of the two picked colors:

| Palette (source) | Roles |
| --- | --- |
| primary ← `accent` | shell, `primary`, `ring`, `accent`, `chart-*`, `scrollbar-*`, `shadow-color`, all `sidebar-*` |
| neutral ← `surface` | `background` (tone 97 light / 7 dark), `foreground` (12 / 90) |
| container ← `surface` | `card`, `popover` (96 / 10), `muted` (92 / 17), `secondary` (90 / 30) |
| neutral-variant ← `surface` | `muted-foreground` (32 / 78, solved), `border` (80 / 30), `input` (76 / 34) |

The shell's contrast machinery (7:1 shell text with a 0.15 margin, muted text solved to
4.65:1 against the canvas *and* the card) is kept as a legibility floor on top: Material
tones are our choice, readable text over them is not. Intensity is a chroma lift
(0.55–1.0 — the slider means "how strong", never "whether at all") plus the existing
shell depth shift.

### The achromatic guarantee

Chroma is only ever *derived from* a picked color: zero in, zero out. Two subtleties make
that hold exactly:

- `Hct.fromInt` reports a phantom chroma of ~2–3 for pure greys (a CAM16 white-point
  artifact — `#f6f6f6` measures 2.8), so the chroma budget is gated on an exact RGB
  channel spread rather than measured HCT chroma.
- Budgets below 0.3 build their tones from `argbFromLstar` directly, so no solver noise
  can tint a neutral. Black, white and grey now render every derived role at `s: 0%` —
  verified live over CDP: red accent + black surface gives `rgb(20,20,20)` in dark mode
  and `rgb(245,245,245)` in light mode, with the red chrome intact.

Charts follow the same rule: a colored theme gets hue-separated series; a neutral theme
gets a monochrome tone ladder rather than invented hues.

### Curated pairs re-curated

The 30 pairings are rebuilt to a calm rule: muted mid-tone shells with softly tinted
same-family or gently related surfaces (tone-on-tone and analogous, plus quiet classics
such as navy + warm sand). Pinned by test: every pair's shell stays ≤ 48 HCT chroma and
its surface ≤ 14.

### Verification

- 14 tests in `tests/app-chrome-theme.test.mts`, including the achromatic invariant, the
  M3 role-tone pins in both modes, and the contrast sweep (≥7:1 body, ≥4.5:1 muted over
  every preset, pair and spread of hues at three intensities in both modes).
- Full suite failure set identical to the pre-existing baseline (23).
- Typecheck unchanged (31 pre-existing errors, none in touched files).
- Live over CDP: the lavender pair renders the dark ladder as `300 2% 8%` (canvas) /
  `260 5% 11%` (card) / `260 4% 17%` (muted); red + black renders pure neutral as above.

This supersedes §10's chroma-solving wash (`SURFACE_CHROMA` is gone). The two-color
preference model, token ownership split, migration and picker work from §10 are
unchanged.

## 13. Auto keeps the window it always had

§12 put every main-area role on Material tones, Auto (`surface: null`) included,
which quietly repainted every window whose owner never opened Appearance: with the
default accent, light cards went from white to `rgb(229,245,255)`, muted fills
from `rgb(241,243,243)` to `rgb(211,235,248)`, and menus and popovers — which use
the card color — turned light blue with them. §10's contract, that an untouched
window is unchanged, is restored:

- On Auto, `autoMainArea` derives the main area as the faint wash of the accent's
  hue it always had. Light is byte-identical to before for every preset at every
  intensity (the accent is rounded like the CSS triple it used to be parsed
  from); dark keeps §2's stronger wash.
- Only a picked main-area color uses the Material roles (`materialMainArea`).
  Picking the accent itself counts as a pick; the main-area picker hands the
  unchanged shell color back as Auto, so focus passing through its hex field
  keeps Auto.
- Every Auto saturation is gated on the accent's own color, so the achromatic
  guarantee holds there too: a grey accent leaves the Auto main area pure grey.
- The contrast sweep covers Auto alongside the picked colors, and a test pins the
  default theme's Auto main area in both modes.

## 14. One depth ladder

Asked for next: richer, calmer palettes — depth between canvas, cards and menus,
lighter borders, calmer tints, a smaller jump from Auto to a picked color, and
more depth in dark mode. Rendered side by side, the §12/§13 main area had:

- Picked themes put cards on a 20-chroma "container" palette, one tone *darker*
  than the canvas in light mode, so cards read as muddy tinted panels; menus
  used the card color, so they did not separate from cards either.
- Borders at tone 80 (light) — heavier than Auto's, so a pick also looked busier.
- A structural jump: Auto and a pick used different lightness sets, so picking
  any color, even a near-grey, moved every surface and edge.
- Dark cards on a pick came out a saturated navy on a grey canvas.

Every main area now sits on one ladder (`MAIN_AREA_LADDER`), Auto or picked;
a color changes only hue and strength:

| Role | Light tone | Dark tone | Chroma (share of source, cap) |
| --- | --- | --- | --- |
| canvas (`background`) | 98 | 6 | 0.9, ≤ 0.022 |
| `card` | 100 (white) | 10 | light none; dark 0.9, ≤ 0.022 |
| `popover` (menus) | 100 (white) | 13 | light none; dark 0.8, ≤ 0.02 |
| `muted` | 95.5 | 14.5 | 1, ≤ 0.022 |
| `secondary` | 93.5 | 19 | 1.2, ≤ 0.032 light / 0.03 dark |
| `border` / `input` | 89 / 86.5 | 21 / 24 | 0.6, ≤ 0.018 light / 0.016 dark |
| `foreground` | 13 | 92 | small |
| `muted-foreground` | 45 → solved | 66 → solved | small |

Light mode lays white paper (cards, menus) on a softly tinted canvas; dark mode
lifts each layer a few tones above the last, since shadows barely show there.
Auto spends `AUTO_TINT` (0.35) of each budget on the accent's hue — a whisper.
Muted text is solved to 4.65:1 against the canvas, cards, menus *and* muted fills.

### Why OKLCH, not HCT

The first cut built the ladder in HCT and Auto's canvas came out *purple* for a
blue accent. HCT (CAM16) places sRGB greys at hue 209 with a phantom chroma of
about 2.8 near white (0.6 near black), so any tint weaker than that lands on the
wrong side of grey: asking HCT for hue 229 at chroma 1–2, tone 98, returns
`#fcf9f8` — warm. The main area's tints are exactly that faint, so the roles are
now colored in OKLCH (`lib/oklab.ts`), whose neutral axis is sRGB grey: a whisper
keeps its hue and zero chroma is exactly grey. The ladder is still written in
tones (CIELAB L*). `@material/material-color-utilities` is no longer used and is
removed; the tests measure tone from luminance and the pairs' curation rule in
OKLCH chroma (shells ≤ 0.12, surfaces ≤ 0.035).

This supersedes §13's byte-identical Auto: an untouched window keeps its white
cards and near-neutral canvas, but now carries a faint whisper of the accent and
the dark depth steps. The default theme's main area is pinned by test in both
modes, so it only changes on purpose.

## 15. A simpler Appearance panel

The panel had grown to two full inline pickers side by side, thirty pairing
swatches over several lines with the shuffle wrapping onto its own, harmony chips
and eight presets inline, then intensity and grain. It is now, top to bottom:

| Row | Control |
| --- | --- |
| Preview | The window in miniature, once per mode (`ThemePreview`) |
| Mode | System / Light / Dark |
| Color pairings | The curated pairs in one row, and shuffle (see §16) |
| Sidebar color | A swatch button; its popover holds the picker and the eight presets |
| Main area color | A swatch button reading "Auto" until a color is picked; its popover holds the picker, the Auto button and the harmony chips |
| More options | Collapsed: sidebar strength (§17), grain, texture and grain strength |

The preview repaints while a control is dragged, like the window: the panel's
`previewTheme` applies the draft to the document root *and* paints the preview
imperatively, so a drag never re-renders React. Each miniature carries its own
tokens through `applyAppChromeTheme(tile, theme)`, which is what lets the dark
one show while the window is light and gives each mode's intensity slider a
visible effect. Tokens derived from theme tokens (`--selected`, `--border-strong`,
the elevation shadows) resolve where they are declared, so `globals.css` declares
them on `:root, .cairnly-theme-scope`, and the miniatures avoid `dark:` variants — a
light tile can sit inside a dark window.

## 16. Pairings, re-curated

Rendered through the preview, the thirty §12 pairings had three problems: about
ten blue-greys and four neutrals were hard to tell apart; most main areas carried
almost no tint; and in dark mode nearly all of them collapsed into the same
grey-black, because shells that muted keep little saturation through the dark
derivation. Of three directions rendered side by side (refined originals, editor
classics, bold Arc-style), the chosen mix is fourteen pairs, one per family, in
one row:

| Pair | Shell | Main area | Source |
| --- | --- | --- | --- |
| Graphite | `#4b5058` | `#eceef1` | original |
| Stone | `#8a8378` | `#efece6` | original |
| Nord | `#5e81ac` | `#d8dee9` | Nord (Arctic Ice Studio) |
| Ink and paper | `#2e3a52` | `#f2ead9` | original |
| Solarized | `#268bd2` | `#fdf6e3` | Solarized (Ethan Schoonover) |
| Catppuccin | `#8839ef` | `#ccd0da` | Catppuccin Latte |
| Rosé Pine | `#907aa9` | `#f2e9e1` | Rosé Pine Dawn |
| Blossom | `#d27a95` | `#f8eaee` | original |
| Terracotta | `#bf6a4e` | `#f6e6da` | original |
| Gruvbox | `#d79921` | `#fbf1c7` | Gruvbox (Pavel Pertsev) |
| Everforest | `#a7c080` | `#f4f0d9` | Everforest (sainnhe) |
| Forest | `#3e6b4f` | `#e6f0e8` | original |
| Kanagawa | `#7aa89f` | `#dcd7ba` | Kanagawa (rebelot) |
| Lagoon | `#3f8f92` | `#e2f0ef` | original |

The editor palettes take the accent each is known for as the shell and a light
background as the main area; the window still derives its own tones, so they
read as the palette rather than a copy. The rule is tested: 12–16 pairs, every
two pairs at least 0.06 apart in OKLab (in shell or main area), main-area chroma
at most 0.06, readable text over every pair, and a name for each in both
languages. The featured subset and "show all" toggle went with the old set.

Until 2026-10-06 a fresh window (and Reset appearance) wore **Lagoon**: of the fourteen it renders closest to the earlier sky-blue default (`#66c2e9`, main area on Auto) across sidebar, buttons, canvas, fills and borders in both modes. Kanagawa's shell is nearer as a raw color, but its warm beige main area is not. The default is now **Graphite** (§18). Saved themes are untouched.

## 17. One sidebar strength

The two "Color intensity" sliders (light, dark) were described as background
strength, but measured they did three things: the sidebar's vividness (a real,
large effect); the saturation of buttons, links, rings and charts (at the dark
default of 12%, the accent lost about two-thirds of its saturation, which is much
of why dark mode read muted); and almost nothing to the main area, whose tint is
capped.

They are one `sidebarStrength` (0–100) now, and it means what it says:

- It shapes only the sidebar and what sits on it (edges, scrollbars, shadows).
  Buttons, links, rings and charts carry the accent as picked; the main area uses
  fixed per-mode tints (`MAIN_AREA_TINT`, the default window's).
- One value means the same in both modes. Matching raw OKLCH chroma was the wrong
  measure — a pale light sidebar carries little chroma, yet dark colors read less
  colorful at equal chroma — so the mapping was set by rendering light at 60%
  beside dark at 12, 25, 40 and 60%: 25% matched. Light takes the strength as its
  intensity and dark `0.7 × strength²`, so the default 60 gives light 0.6 (as
  before) and dark 0.25, and 100 still reaches a rich dark sidebar.
- Store v20 carries a record's light intensity over as its strength, so light
  mode looks exactly as it did; an explicit strength wins.

With buttons at the accent's full saturation, the button fill's lightness is
also nudged away from its label until the label clears 4.6:1 — a mid-luminance
accent (Nord, Lagoon, red) left neither white nor near-black text at 4.5:1
before, as low as 4.07. A test holds every preset, pairing and a spread of vivid
picks at AA in both modes.

## 18. A deeper dark sidebar, and how deep is the user's

At the default strength the dark sidebar sat at 24–34% lightness (tone 22–30;
Lagoon `#334748`) beside a tone-6 canvas, the lightest and greyest layer in the
window. Copilot's dark theme, which prompted the change, does the opposite: a
deep navy frame (`#0e111c`, tone 5) around a lifted work panel (tone 9). The ask
was a darker, "glossier" sidebar, not a greyer one.

Depth alone made the shell grey once (the old 12% dark default, §9), so the dark
shell now trades lightness and saturation together: the deeper it sits, the
more of the accent's saturation it keeps, past the accent's own as strength
rises. Three curves were rendered across six presets and the deepest chosen.
Gradients stay retired (§10); the sheen comes from depth and saturation.

How deep is a setting, `darkSidebarDepth` (0–100, "Dark mode sidebar depth"
under More options). The dark curve moves linearly between three anchors, where
`i` is the dark sidebar intensity (`0.7 × strength²`):

| Depth | Lightness | Saturation kept | Lagoon |
| --- | --- | --- | --- |
| 0 | `28 − 13i`, 12–34% | `0.22 + 0.78i` | `182 17% 24%`, the previous dark sidebar exactly |
| 75 (default) | `11 − 4i`, 6–14% | `0.8 + 0.6i` | `182 38% 9%`, about the canvas's depth |
| 100 | `6 − 2i`, 3–9% | `0.9 + 0.5i` | `182 41% 4%`, below the canvas, as Copilot frames it |

Light mode ignores it: the light shell is byte-identical at every depth, and
depth moves no main-area or identity token. A record saved before it gets 75.
For every curated accent and strength each step deeper is darker, and sidebar
text clears 7:1 (muted text 4.5:1) at every depth.

Split chats were told apart only by the shell showing through the dock's 8px gap
between them. At the default depth Graphite's shell (tone 6.3) matched its canvas
(6.4) and split chats ran together, so in dark mode the gap lifts 6% toward the
text color (`.dark .cairnly-chat-dock > .dv-grid-view.dv-dockview` in `globals.css`).

The work area's 1px edge had the same problem the other way round: at the border
tone (~20) between a shell and a canvas both near tone 6, it read as a bright
frame (Graphite: `#303030` between `#131416` and `#141415`). Copilot draws no
edge, only a 4-tone fill step. On dark, `--work-canvas-border` is now the canvas
mixed 7% toward the text color, about tone 12 in every pairing.

Since 2026-10-06 the default pairing is **Graphite** (`#4b5058` / `#eceef1`).
Saved themes are untouched; Reset appearance moves to it.

## 19. The app's own color picker, and one Intensity for both areas

The Appearance fields now use `@/ui/color-picker`, adapted from the 21st.dev
(kibo-ui) shadcn ColorPicker and built on the app's own Button, Input, Select
and Radix Slider. It is split into parts: a saturation/brightness field, an
eyedropper (Chromium's `EyeDropper`, hidden where absent), a hue slider, a
HEX/RGB/HSL readout and an editable hex. Two things changed from the original.
Conversions live in `lib/color-convert.ts` instead of the `color` package. And
four bugs were fixed: RGB channels written into HSL state, a field that moved
only saturation, leaked pointer listeners, and a hex that could not be edited.
It keeps what §5 required of any replacement: the field is a `role="slider"`
with arrow keys (Shift for steps of 10), and drags use pointer capture. Its
state is HSV, so a grey or black keeps the hue it was given. Theme colors are
opaque, so the original's alpha slider was left out. `onChange` previews and
`onChangeEnd` commits, as before. `react-colorful` and its CSS are no longer
used; the package stays in `package.json` until a lockfile regeneration can
drop it.

**One Intensity for both areas**, as Zen Browser has one strength slider. The
Intensity slider follows the Sidebar / Main area switch above the color field.
On Sidebar it is `sidebarStrength` (§20 since made it an opacity too). On Main area it is
`mainAreaStrength`, 0–100 (store v25; earlier records read 100), in both modes
alike. A separate opacity slider in the picker was tried and dropped as one
control too many. Main-area strength fades the color toward the plain neutral
canvas (tone 6 dark, 98 light), mixing in OKLab: lightness eases toward the
canvas, chroma scales down and hue is kept. A picked color fades through
`pickedArea`, so the layers above it lift or deepen from the faded canvas, and
an Auto tint scales its chroma the same way. At 0 the main area is the plain
grey ladder; text keeps its contrast at every step, and the sidebar's tokens do
not move. The pickers show and compare colors at full strength, so a color is
never faded twice.

The card itself became one compact column, after Zen's picker. The area switch
and the mode share its top row; the color field, Intensity and, while the
switch is on Sidebar, Grain follow. The curated pairings set both areas at
once, so they sit above the card rather than inside a panel whose controls
follow the switch.

## 20. As simple as Arc and Zen

Asked for: as simple as possible for the end user, with some flexibility; no
Advanced section; no restrictions the user cannot see; sensible defaults;
Arc's and Zen's level of customization as the target.

**One rule for Intensity.** Both areas' Intensity is an opacity: how much of
the color shows over plain white (light mode) or plain black (dark mode), the
way Zen's opacity works. At 100% the area is the color exactly. The sidebar
mixes in sRGB, like a layer at that opacity, so a dark shade stays deep and
vivid rather than grey (§18's aim, now without a curve). The main area keeps
§19's OKLab fade toward its neutral canvas, so its layers keep their steps. The
sidebar's default is 25%, a soft tint in light mode and a deep shade in dark.
Saved strengths from the old curve map linearly onto the new scale (0–100 to
10–35, store v26), so the old default of 60 lands on 25 and each sidebar keeps
about its look.

**The sidebar has one color for both modes, and any color goes.** Its text is
white or a near-black of its hue, whichever reads, falling back to pure black
on the rare mid tone where neither clears WCAG AA; white and black always
clear 4.58:1 between them. The color itself is never nudged. §17's light curve
(lightness held in 76–96%), §18's dark depth curves and `darkSidebarDepth`
are gone, and so is dark mode's own sidebar color (`darkShell`, dropped from
Space storage on the next reconcile): one color shaded for dark mode reads as
the same theme.

**The main area keeps a color per mode, within a band its text can read
on.** This is the one rule left, because light mode's body text is dark and
dark mode's is light. It is looser than before: light mode's canvas goes no
darker than tone 76 (was 85) and dark mode's no lighter than tone 26 (was 24),
the widest band where body and card text hold 7:1 and secondary text 4.5:1
for every hue (measured over about 8,000 picks at the band edges). The rule
is visible: the picker shades the colors outside the band, the marker cannot
enter them, a typed or sampled color lands on the nearest one inside, and a
line under the field says why. `fitsMainArea` is the shared test, and
`clampSurface` always returns a color that passes it. Picking a main-area
color sets that mode's own color and the hue the other mode's Auto main area
follows.

**What went.** The Advanced section: the side-by-side preview (the window
itself is the preview), the Light and Dark main-area pickers (the panel edits
the mode on screen), the dark sidebar picker and depth, the grain texture
choice (the stored texture keeps its default) and the harmony chips. So did
the unused sidebar-only presets and hue rotation. What is left: curated
pairings with a shuffle; one panel with the Sidebar / Main area switch and
the mode, the color field, Intensity, and the sidebar's grain; and Reset.

**Customize Space picks colors the same way.** Its eight fixed color dots and
the system color input gave way to the shared pairings row (`ColorPairings`)
and the same field in a popover (`ThemeColorPopover`). It is still the only
place to recolor a Space you are not in. A pairing brings its main area along,
as in Appearance; a custom color changes the sidebar alone. Both save with the
dialog.

