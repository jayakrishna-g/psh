# Desktop Localization Architecture

> Version: 1.1
> Updated: 2026-06-09
> Scope: `apps/desktop` renderer localization
> Supported languages: English (`en`) and Simplified Chinese (`zh-CN`)

This document describes the current localization structure for the desktop
renderer. It intentionally reflects the renderer-owned Zustand preference model
used by the app today. Older designs used Electron-store and IPC for language
preference persistence; that is no longer the ownership model for renderer-only
language switching.

## Goals

- English is the fallback language.
- `zh-CN` resources are loaded when the system language or user preference asks
  for Chinese.
- The user can override automatic detection from Settings.
- Renderer language preference is persisted with the existing renderer
  preferences Zustand store.
- Translation keys are tracked through `i18n-types.ts` and stored in shared
  JSON resource files.
- AI system prompts, brand names, CSS classes, internal identifiers, and API
  protocol strings stay in English unless they are explicitly user-facing copy.

## Ownership

Language preference is renderer-owned UI preference state.

| Area | Owner | Notes |
| --- | --- | --- |
| Translation resources | `packages/localization/renderer/*/*.json` | Source of translated strings. |
| i18n runtime | `desktop/src/renderer/src/lib/i18n.ts` | Initializes i18next and loads resources. |
| Language preference | `desktop/src/renderer/src/state/preferences-store.ts` | Zustand persist under `cairnly:renderer:preferences:v1`. |
| Settings UI | `desktop/src/renderer/src/features/settings/components/SettingsPage.tsx` | Updates the Zustand preference and calls `changeAppLanguage`. |
| Main process | None | No locale IPC or Electron-store field is needed for renderer language switching. |

Do not add IPC only to switch renderer language. If a future main-process or
runtime feature needs the selected language, pass it through a purpose-built
integration instead of making Electron-store the source of truth for renderer
preferences.

## Runtime Flow

The renderer boot sequence is:

1. `main.tsx` imports `i18nReady` and awaits it before rendering.
2. `i18n.ts` reads `useRendererPreferencesStore.getState().language`.
3. If the preference is `en` or `zh-CN`, that language wins.
4. If the preference is `auto`, `navigator.language` is resolved:
   - `zh`, `zh-CN`, `zh-Hans`, and other `zh-*` values resolve to `zh-CN`.
   - everything else resolves to `en`.
5. English resources are synchronously available in the bundle.
6. Chinese resources are lazy loaded when `zh-CN` is selected or detected.
7. `fallbackLng: 'en'` keeps missing strings in English.

Language switching at runtime:

1. The Settings language select writes `auto`, `en`, or `zh-CN` to the Zustand
   preferences store.
2. The same handler calls `changeAppLanguage(nextPreference)`.
3. `changeAppLanguage` resolves `auto` to the current system language, loads
   `zh-CN` resources when needed, then calls `i18n.changeLanguage`.

## Current Files

```text
the repo root
|-- localization/
|   `-- renderer/
|       |-- en/
|       |   |-- auth.json
|       |   |-- chat.json
|       |   |-- common.json
|       |   |-- developer.json
|       |   |-- dialogs.json
|       |   |-- errors.json
|       |   |-- marketplace.json
|       |   |-- notifications.json
|       |   |-- onboarding.json
|       |   |-- settings.json
|       |   |-- sidebar.json
|       |   `-- workspace.json
|       `-- zh-CN/
|           |-- auth.json
|           |-- chat.json
|           |-- common.json
|           |-- developer.json
|           |-- dialogs.json
|           |-- errors.json
|           |-- marketplace.json
|           |-- notifications.json
|           |-- onboarding.json
|           |-- settings.json
|           |-- sidebar.json
|           `-- workspace.json
`-- desktop/
    `-- src/
        |-- renderer/src/lib/i18n.ts
        |-- renderer/src/lib/i18n-types.ts
        |-- renderer/src/state/preferences-store.ts
        |-- renderer/src/features/onboarding/components/OnboardingPage.tsx
        `-- renderer/src/features/settings/components/SettingsPage.tsx
```

There is no localization IPC module, no `IPC.getLocale`, no `IPC.setLocale`, and
no `uiLanguage` field in the main-process Electron-store schema.

## Supported Namespaces

The desktop renderer currently uses these i18next namespaces:

| Namespace | File | Purpose |
| --- | --- | --- |
| `common` | `common.json` | Generic buttons, statuses, and shared labels. |
| `sidebar` | `sidebar.json` | Sidebar navigation, workspace rows, chat list actions. |
| `settings` | `settings.json` | Settings page sections and controls. |
| `chat` | `chat.json` | Chat UI, composer, panels, message actions, git labels. |
| `dialogs` | `dialogs.json` | Confirmation and modal copy. |
| `workspace` | `workspace.json` | Add-workspace pages and workspace connection forms. |
| `marketplace` | `marketplace.json` | Marketplace catalog, install flows, and catalog errors. |
| `onboarding` | `onboarding.json` | First-run onboarding, setup checks, and onboarding language switch. |
| `auth` | `auth.json` | Sign-in and signed-out screens. |
| `developer` | `developer.json` | Developer diagnostics and preview tooling. |
| `notifications` | `notifications.json` | Runtime, update, network, git, file, and toast copy. |
| `errors` | `errors.json` | User-facing error messages. |

When adding a new namespace, update `NAMESPACES` in `i18n.ts`, add JSON files in
both languages, and extend `i18n-types.ts`.

## Language Preference Shape

The persisted renderer preference uses this type:

```ts
export type UiLanguagePreference = 'auto' | 'en' | 'zh-CN';
```

`auto` is the default. It means "follow the current browser/system language".
The persisted preference lives inside `cairnly:renderer:preferences:v1` through
Zustand's `persist` middleware. The store version that introduced language
preference is version `6`.

## i18n Initialization

The active implementation keeps English inline and loads Chinese only when
needed:

```ts
import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';
import { useRendererPreferencesStore } from '@/state/preferences-store';

function detectLocale(): 'en' | 'zh-CN' {
  const preference = useRendererPreferencesStore.getState().language;
  if (preference !== 'auto') return preference;
  return resolveLocale(navigator.language || 'en');
}
```

This replaces the older preload/main-process approach. The renderer can read
Zustand's localStorage-backed preference synchronously during boot, so there is
no need for `sendSync`, preload injection, or Electron-store locale fields.

## Settings UI

The Settings page exposes:

- `Auto (follow system)`
- `English`
- `简体中文`

The select value is the persisted `UiLanguagePreference`. Selecting a value
updates the Zustand store and changes i18n immediately.

The labels themselves are translated through the `settings` namespace:

```json
{
  "language": "Language",
  "language_auto": "Auto (follow system)",
  "language_en": "English",
  "language_zh_cn": "简体中文"
}
```

The Chinese resource may keep language names in their native form when that is
clearer for users.

## Component Usage

Use `useTranslation` in components:

```tsx
import { useTranslation } from 'react-i18next';

function SidebarButton() {
  const { t } = useTranslation('sidebar');
  return <span>{t('new_chat')}</span>;
}
```

For multiple namespaces, pass an array and prefix cross-namespace keys:

```tsx
const { t } = useTranslation(['chat', 'common']);

t('chat:new_chat_title');
t('common:cancel');
```

For interpolation:

```json
{
  "waiting_for": "Waiting for {{name}}"
}
```

```tsx
t('waiting_for', { name: agentName });
```

## Key Conventions

- Use lowercase snake_case keys.
- Keep keys descriptive enough to find through search.
- Prefer namespace-specific keys over overloaded global keys.
- Use `_plural` keys for English plural variants when i18next pluralization
  needs them.
- Use `{{name}}` interpolation variables.
- Translate `Cairnly` as `智达` in Chinese UI copy. Keep model names such as `Kimi`,
  editor names, CSS classes, internal IDs, and protocol constants unchanged.
- Do not localize AI system prompts unless there is a separate product decision
  to do so.

## Adding or Changing Copy

1. Pick the namespace that owns the surface.
2. Add the key to `localization/renderer/en/<namespace>.json`.
3. Add the matching key to `localization/renderer/zh-CN/<namespace>.json`.
4. Add the key to the matching interface in `i18n-types.ts`.
5. Replace hardcoded component text with `t('key')`.
6. If the text appears in a static source test, update the test expectation.
7. Run a focused source test or app check when available.

English is the fallback and should be treated as the canonical source text.
Chinese translations should preserve technical terms when translating them would
make the UI harder to scan.

## What Not To Do

- Do not reintroduce `desktop/src/main/ipc/localization.ts`.
- Do not add `getLocale` or `setLocale` IPC channels for renderer-only language
  switching.
- Do not add `uiLanguage` to the main Electron-store schema for renderer-only
  preferences.
- Do not mirror React Query data or Electron-store records into the renderer
  preferences store.
- Do not use browser language detector caching as a second source of truth. The
  app-owned preference source is Zustand.

## CLI and Runtime

This repository currently has renderer localization resources only under
`packages/localization`. CLI and Python runtime localization are not part of
the active desktop renderer structure described here.

If CLI or runtime localization is added later:

- keep it separate from the desktop renderer i18next setup;
- use `CAIRNLY_LANG` as an explicit integration boundary where needed;
- do not let CLI/runtime preferences redefine the renderer's Zustand-owned
  language preference.

## Review Checklist

- English and `zh-CN` resource files both include every new key.
- `i18n-types.ts` includes the new keys.
- User-facing hardcoded text in the touched component has been moved to `t()`.
- The Settings language selector persists `auto`, `en`, or `zh-CN` in Zustand.
- There are no localization IPC channels or preload globals.
- Missing Chinese resources fall back to English.
- System prompts, brand names, internal IDs, and protocol values remain
  untranslated.
