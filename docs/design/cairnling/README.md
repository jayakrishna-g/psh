# Cairnling desktop pet

`concept.png` preserves the approved mint companion. `preview.png`, `preview-dark.png`, and `preview-narrow.png` show the real pet surface, menu, and Appearance controls inside an illustrative, isolated preview. These are not screenshots of the installed desktop application.

The integration mounts in the authenticated Desktop renderer, with workspace-scoped working/completion reactions and renderer-owned preferences. There are no new Runtime APIs, Electron permissions, or external asset requests. The editable vector and motion source is `apps/desktop/scripts/generate-cairnling.mjs`.

## Verification — 2026-09-07

- 20 unit tests passed: pet controller/asset validation, pet preference persistence and migration, and existing renderer preference tests.
- 11 Playwright scenarios passed against the production-built preview using local Chrome. They cover every vector pose, pointer capture/cancellation, keyboard movement and menu focus, hide/restore, saved position, manual/system reduced motion, simulated task reactions, simulated document visibility, narrow English/Chinese layouts, 2× display density, and animation-chunk failure fallback.
- Axe WCAG 2/2.1 A/AA checks reported zero violations in the pet settings and open menu in light/dark mode and the narrow Chinese layout. This is component coverage, not an app-wide accessibility certification.
- Full Electron main/preload/renderer production bundling and `verify:renderer-themes` passed. This machine needed `NODE_DISABLE_COMPILE_CACHE=1` for a stale local esbuild-resolution mismatch; no application build configuration was changed. Existing Lottie `eval` and unrelated bundle-size/externalized-module warnings remain.
- Desktop TypeScript checking reports 28 pre-existing diagnostics. A read-only compiler-host comparison substituted HEAD versions of the touched tracked files and excluded the new pet files: the same 28 diagnostic file/code identities remained. No diagnostics originate in the pet feature.
- Pet source/preview/test formatting and `git diff --check` passed.

Native Electron launch, installed-app login/runtime events, packaging, and cross-platform testing were not performed. The browser task/visibility controls are simulations. Nothing was installed, published, committed, or pushed by this UI verification.

## Repeat the checks

From `apps/desktop`, after installing the workspace dependencies and building `runtime-bindings`:

```sh
node --no-experimental-webstorage --import tsx --test tests/desktop-pet.test.mts tests/desktop-pet-preferences.test.mts tests/preferences-store.test.mts
npm run test:cairnling:ui
CAIRNLING_TEST_PRODUCTION=1 npm run test:cairnling:ui
npm run build:electron
```

For browser tests, install Playwright Chromium or set `CAIRNLING_CHROMIUM_PATH` to an existing Chrome executable. The `--no-experimental-webstorage` flag is only needed on Node versions that expose experimental global localStorage without a backing file.

For a native smoke test, launch an isolated development build with its own data directory; verify login gating, workspace switching, real task start/completion, resizing/minimizing/restoring, Appearance controls, and quit/relaunch persistence. Do not substitute an installed production data directory.
