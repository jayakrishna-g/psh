/**
 * Persisted renderer-owned preferences.
 *
 * This store intentionally excludes app records owned by Electron-store and
 * async data owned by React Query. It is for UI defaults, terminal
 * presentation/interaction preferences, and renderer-only app preferences.
 */

import { stashLegacyAppColors } from '../lib/theme/legacy-stash';
import type { PtySessionLifetime } from '@shared/terminal-types';
import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';
import { DEFAULT_DESKTOP_PET, normalizeDesktopPet, patchDesktopPetPreference, type DesktopPetPreference } from '../features/desktop-pet/pet-model';

export type DesktopChatMode = 'code' | 'chat';
export type UiLanguagePreference = 'auto' | 'en' | 'zh-CN';
export const CHAT_WIDTHS = ['comfortable', 'wide', 'full'] as const;
export type ChatWidth = typeof CHAT_WIDTHS[number];
// T3 Code floors it at 40; ours goes to 20 for a clearer glass.
export const MIN_GLASS_OPACITY = 20;
export const MAX_GLASS_OPACITY = 100;

/**
 * Interface settings outside the theme, as T3 Code has them: how solid the
 * glass of menus, dialogs and the composer is, and how wide the chat column
 * grows. The colours themselves are the theme model's (lib/theme).
 */
export type AppearancePreference = {
  /** 40–100%; 80 is the glass as designed. */
  glassOpacity: number;
  chatWidth: ChatWidth;
  /** T3's composerCollapseOnScroll: scrolling back through a chat rests the composer to one row. */
  composerMinimize: boolean;
};

export const DEFAULT_APPEARANCE: AppearancePreference = {
  glassOpacity: 30,
  chatWidth: 'comfortable',
  composerMinimize: true,
};

export type DesktopDefaults = {
  llmId: string | null;
  mode: string | null;
  chatMode: DesktopChatMode;
};

/** No built-in default model: an unset default resolves to the first available one. */
export const DEFAULT_LLM_ID: DesktopDefaults['llmId'] = null;
export const DEFAULT_CHAT_MODE: DesktopChatMode = 'code';

export function migrateDefaultLlmId(
  value: DesktopDefaults['llmId'] | undefined,
): DesktopDefaults['llmId'] {
  return typeof value === 'string' && value ? value : DEFAULT_LLM_ID;
}

/** "Approve for me" out of the box.
 *
 * `null` here still resolves to the same posture (see
 * `composerModeFromDefault`), which is what carries the default to people who
 * installed before this and never opened the setting. Naming it explicitly is
 * what makes the Settings dropdown show the mode that is actually in force on
 * a fresh install, rather than falling back to the first choice in the list.
 */
export const DEFAULT_DEFAULTS: DesktopDefaults = {
  llmId: DEFAULT_LLM_ID,
  mode: 'auto',
  chatMode: DEFAULT_CHAT_MODE,
};

export type TerminalCursorStyle = 'bar' | 'block' | 'underline';

export type TerminalSettings = {
  sessionLifetime: PtySessionLifetime;
  scrollbackLines: number;
  fontSize: number;
  lineHeight: number;
  cursorStyle: TerminalCursorStyle;
  cursorBlink: boolean;
  confirmMultiLinePaste: boolean;
  confirmKillRunningProcess: boolean;
};

export const DEFAULT_TERMINAL_SETTINGS: TerminalSettings = {
  sessionLifetime: 'pane',
  scrollbackLines: 10000,
  fontSize: 13,
  lineHeight: 1.2,
  cursorStyle: 'bar',
  cursorBlink: true,
  confirmMultiLinePaste: true,
  confirmKillRunningProcess: true,
};

export const DEFAULT_UI_LANGUAGE: UiLanguagePreference = 'auto';

export type DesktopNotificationSettings = {
  desktopEnabled: boolean;
};

export const DEFAULT_NOTIFICATION_SETTINGS: DesktopNotificationSettings = {
  desktopEnabled: true,
};

export type TranscriptSettings = {
  /** Lead each step of a chat's work (a read, a search, a command) with its glyph. */
  showToolIcons: boolean;
  /** Offer the user's likely next prompt in the empty composer after a reply; Tab fills it in. */
  suggestNextPrompt: boolean;
  /** Where the user's own messages sit: on the right opposite the assistant ('sides'), or in one column ('stacked'). */
  messageLayout: MessageLayout;
};

export type MessageLayout = 'sides' | 'stacked';
export const MESSAGE_LAYOUTS: readonly MessageLayout[] = ['sides', 'stacked'];

// Tool icons are off by default: each step's verb and target already say what
// it did, and a column of plain rows sits quieter beside the answer. Next-prompt
// suggestions are on: one small call to the chat's own model per finished reply.
export const DEFAULT_TRANSCRIPT_SETTINGS: TranscriptSettings = {
  showToolIcons: false,
  suggestNextPrompt: true,
  messageLayout: 'sides',
};

type RendererPreferencesState = {
  defaults: DesktopDefaults;
  terminal: TerminalSettings;
  language: UiLanguagePreference;
  notifications: DesktopNotificationSettings;
  appearance: AppearancePreference;
  desktopPet: DesktopPetPreference;
  transcript: TranscriptSettings;

  patchDefaults: (next: Partial<DesktopDefaults>) => void;
  resetDefaults: () => void;
  patchTerminal: (next: Partial<TerminalSettings>) => void;
  resetTerminal: () => void;
  setLanguage: (language: UiLanguagePreference) => void;
  patchNotifications: (next: Partial<DesktopNotificationSettings>) => void;
  patchAppearance: (patch: Partial<AppearancePreference>) => void;
  patchDesktopPet: (next: Partial<DesktopPetPreference>) => void;
  patchTranscript: (next: Partial<TranscriptSettings>) => void;
};

function clampNumber(value: unknown, fallback: number, min: number, max: number): number {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, num));
}

function normalizeDefaults(value: unknown): DesktopDefaults {
  if (!value || typeof value !== 'object') return { ...DEFAULT_DEFAULTS };
  const parsed = value as Partial<DesktopDefaults>;
  return {
    llmId:
      parsed.llmId === null || typeof parsed.llmId === 'string'
        ? parsed.llmId
        : DEFAULT_DEFAULTS.llmId,
    mode: typeof parsed.mode === 'string' ? parsed.mode : null,
    chatMode: parsed.chatMode === 'chat' ? 'chat' : DEFAULT_DEFAULTS.chatMode,
  };
}

function normalizeTerminal(value: unknown): TerminalSettings {
  if (!value || typeof value !== 'object') return { ...DEFAULT_TERMINAL_SETTINGS };
  const parsed = value as Partial<TerminalSettings>;
  return {
    sessionLifetime: parsed.sessionLifetime === 'workspace' ? 'workspace' : 'pane',
    scrollbackLines: clampNumber(parsed.scrollbackLines, DEFAULT_TERMINAL_SETTINGS.scrollbackLines, 1000, 100000),
    fontSize: clampNumber(parsed.fontSize, DEFAULT_TERMINAL_SETTINGS.fontSize, 10, 24),
    lineHeight: clampNumber(parsed.lineHeight, DEFAULT_TERMINAL_SETTINGS.lineHeight, 1, 2),
    cursorStyle: parsed.cursorStyle === 'block' || parsed.cursorStyle === 'underline' ? parsed.cursorStyle : 'bar',
    cursorBlink: parsed.cursorBlink ?? DEFAULT_TERMINAL_SETTINGS.cursorBlink,
    confirmMultiLinePaste: parsed.confirmMultiLinePaste ?? DEFAULT_TERMINAL_SETTINGS.confirmMultiLinePaste,
    confirmKillRunningProcess:
      parsed.confirmKillRunningProcess ?? DEFAULT_TERMINAL_SETTINGS.confirmKillRunningProcess,
  };
}

function normalizeLanguage(value: unknown): UiLanguagePreference {
  return value === 'en' || value === 'zh-CN' || value === 'auto'
    ? value
    : DEFAULT_UI_LANGUAGE;
}

function normalizeNotifications(value: unknown): DesktopNotificationSettings {
  if (!value || typeof value !== 'object') return { ...DEFAULT_NOTIFICATION_SETTINGS };
  const parsed = value as Partial<DesktopNotificationSettings>;
  return {
    desktopEnabled: typeof parsed.desktopEnabled === 'boolean'
      ? parsed.desktopEnabled
      : DEFAULT_NOTIFICATION_SETTINGS.desktopEnabled,
  };
}

export function normalizeAppearancePreference(value: unknown): AppearancePreference {
  const parsed = (value && typeof value === 'object' ? value : {}) as Partial<AppearancePreference>;
  return {
    glassOpacity: Math.round(clampNumber(parsed.glassOpacity, DEFAULT_APPEARANCE.glassOpacity, MIN_GLASS_OPACITY, MAX_GLASS_OPACITY) / 5) * 5,
    chatWidth: CHAT_WIDTHS.includes(parsed.chatWidth as ChatWidth) ? parsed.chatWidth as ChatWidth : DEFAULT_APPEARANCE.chatWidth,
    composerMinimize: typeof parsed.composerMinimize === 'boolean' ? parsed.composerMinimize : DEFAULT_APPEARANCE.composerMinimize,
  };
}

function normalizeTranscript(value: unknown): TranscriptSettings {
  if (!value || typeof value !== 'object') return { ...DEFAULT_TRANSCRIPT_SETTINGS };
  const parsed = value as Partial<TranscriptSettings>;
  return {
    showToolIcons: typeof parsed.showToolIcons === 'boolean'
      ? parsed.showToolIcons
      : DEFAULT_TRANSCRIPT_SETTINGS.showToolIcons,
    suggestNextPrompt: typeof parsed.suggestNextPrompt === 'boolean'
      ? parsed.suggestNextPrompt
      : DEFAULT_TRANSCRIPT_SETTINGS.suggestNextPrompt,
    messageLayout: MESSAGE_LAYOUTS.includes(parsed.messageLayout as MessageLayout)
      ? (parsed.messageLayout as MessageLayout)
      : DEFAULT_TRANSCRIPT_SETTINGS.messageLayout,
  };
}

function applyDevChatModeOverride(defaults: DesktopDefaults): DesktopDefaults {
  // `import.meta.env` is injected by Vite, but this store is also imported by
  // plain-Node renderer contract tests where the object is absent.
  const forced = import.meta.env?.VITE_CAIRNLY_FORCE_CHAT_MODE;
  if (forced === 'code' || forced === 'chat') {
    return { ...defaults, chatMode: forced };
  }
  return defaults;
}

export const useRendererPreferencesStore = create<RendererPreferencesState>()(
  persist(
    (set) => ({
      defaults: applyDevChatModeOverride({ ...DEFAULT_DEFAULTS }),
      terminal: { ...DEFAULT_TERMINAL_SETTINGS },
      language: DEFAULT_UI_LANGUAGE,
      notifications: { ...DEFAULT_NOTIFICATION_SETTINGS },
      appearance: { ...DEFAULT_APPEARANCE },
      desktopPet: normalizeDesktopPet(DEFAULT_DESKTOP_PET),
      transcript: { ...DEFAULT_TRANSCRIPT_SETTINGS },
      patchDesktopPet: (next) => set((current) => ({
        desktopPet: patchDesktopPetPreference(current.desktopPet, next),
      })),
      patchTranscript: (next) => set((current) => ({
        transcript: normalizeTranscript({ ...current.transcript, ...next }),
      })),

      patchDefaults: (next) =>
        set((current) => ({
          defaults: applyDevChatModeOverride(
            normalizeDefaults({ ...current.defaults, ...next }),
          ),
        })),
      resetDefaults: () => set({ defaults: applyDevChatModeOverride({ ...DEFAULT_DEFAULTS }) }),
      patchTerminal: (next) =>
        set((current) => ({
          terminal: normalizeTerminal({ ...current.terminal, ...next }),
        })),
      resetTerminal: () => set({ terminal: { ...DEFAULT_TERMINAL_SETTINGS } }),
      setLanguage: (language) => set({ language: normalizeLanguage(language) }),
      patchNotifications: (next) =>
        set((current) => ({
          notifications: normalizeNotifications({ ...current.notifications, ...next }),
        })),
      patchAppearance: (patch) => set((state) => ({ appearance: normalizeAppearancePreference({ ...state.appearance, ...patch }) })),
    }),
    {
      name: 'cairnly:renderer:preferences:v1',
      // v3 made hosted chat the default entry experience.
      // v4 makes Kimi the default model while preserving any existing
      // non-null user-selected model.
      // v5 makes code mode the default entry experience.
      // v6 adds renderer-owned UI language preference.
      // v7 adds native desktop notification preferences.
      // v8 makes GLM 5.2 Fast the default model and centralizes model selection.
      // v9 adds the renderer-owned Arc-style window chrome preference.
      // v10 makes that preference the application theme and adds sidebar grain.
      // v11 adds configurable grain texture and opacity.
      // v12 adds mode-aware color intensity and bounds grain to a subtle range.
      // v13 retires gradients and texture variants, and expands grain strength.
      // v14 stores independent light and dark mode color intensities.
      // v15 constrains grain opacity to the production texture range.
      // v16 raises the grain opacity range for a stronger visible texture.
      // v17 fixes grain at full strength and removes its user-facing slider.
      // v19 adds Cairnling's renderer-only visibility, animation, roaming, and position.
      // v20 retires the shell gradient; the second color now paints the main
      // work area instead of a gradient stop (null = derived from the accent).
      // v21 folds the per-mode intensities into one sidebar strength, carrying
      // the light intensity over.
      // v22 shows the Pet on its shortcut by default; earlier records, which
      // all carried the old always-show default, move to it once.
      // v23 adds how deep the dark sidebar sits; `merge` gives earlier records
      // the default.
      // v24 adds transcript display settings; tool icons start hidden.
      // v25 adds the main area's strength; `merge` gives earlier records the
      // full color.
      // v26 makes the sidebar strength an opacity over plain white or black
      // and drops the dark sidebar depth; old strengths map onto the new
      // scale, so a sidebar keeps about the look it had.
      // v27 hands the colours to T3 Code's theme model: they leave this
      // record, stashed first for lib/theme/legacy-migration.ts to read.
      // v28 retires the sidebar grain for T3 Code's glass opacity and chat
      // width (`appearance`); `merge` gives every record the defaults.
      version: 28,
      storage: createJSONStorage(() => localStorage),
      // Hand off any persisted shape — including unversioned legacy records —
      // to `merge`, which normalizes each field with sensible fallbacks.
      // Without this, Zustand discards mismatched-version state and warns.
      migrate: (persisted, fromVersion) => {
        const value = (persisted ?? {}) as Partial<RendererPreferencesState>;
        const legacyWindowTheme = (value as { appChromeTheme?: unknown }).appChromeTheme;
        if (fromVersion < 27 && legacyWindowTheme) stashLegacyAppColors(legacyWindowTheme);
        const prevDefaults = (value.defaults ?? {}) as Partial<DesktopDefaults>;
        const migratedLlmId = migrateDefaultLlmId(prevDefaults.llmId);
        if (fromVersion < 3) {
          // Move legacy records onto the current defaults.
          return {
            ...(value as RendererPreferencesState),
            defaults: {
              ...DEFAULT_DEFAULTS,
              ...prevDefaults,
              chatMode: DEFAULT_CHAT_MODE,
              llmId: migratedLlmId ?? DEFAULT_LLM_ID,
            },
          } as RendererPreferencesState;
        }
        if (fromVersion < 4) {
          return {
            ...(value as RendererPreferencesState),
            defaults: {
              ...DEFAULT_DEFAULTS,
              ...prevDefaults,
              llmId: migratedLlmId ?? DEFAULT_LLM_ID,
            },
          } as RendererPreferencesState;
        }
        if (fromVersion < 5) {
          return {
            ...(value as RendererPreferencesState),
            defaults: {
              ...DEFAULT_DEFAULTS,
              ...prevDefaults,
              chatMode: DEFAULT_CHAT_MODE,
              llmId: migratedLlmId ?? DEFAULT_LLM_ID,
            },
          } as RendererPreferencesState;
        }
        if (fromVersion < 18) {
          return {
            ...(value as RendererPreferencesState),
            defaults: {
              ...DEFAULT_DEFAULTS,
              ...prevDefaults,
              llmId: migratedLlmId,
            },
          } as RendererPreferencesState;
        }
        if (fromVersion < 22 && value.desktopPet) {
          // Always-show was the default, so it says nothing about a choice:
          // the Pet waits for its shortcut. A Pet switched off stays off.
          return {
            ...(value as RendererPreferencesState),
            desktopPet: { ...value.desktopPet, displayMode: 'shortcut' },
          } as RendererPreferencesState;
        }
        return value as RendererPreferencesState;
      },
      // `chatMode` is intentionally not persisted: it is feature-flagged and
      // should always start at the default (code) on a fresh load rather than
      // resurrecting a previous in-session selection. It stays togglable within
      // a session via `patchDefaults`.
      partialize: ({
        defaults,
        terminal,
        language,
        notifications,
        appearance,
        desktopPet,
        transcript,
      }) => ({
        defaults: { llmId: defaults.llmId, mode: defaults.mode } as DesktopDefaults,
        terminal,
        language,
        notifications,
        appearance,
        desktopPet,
        transcript,
      }),
      merge: (persisted, current) => {
        const value = persisted as Partial<RendererPreferencesState> | undefined;
        return {
          ...current,
          defaults: applyDevChatModeOverride({
            ...normalizeDefaults(value?.defaults),
            chatMode: DEFAULT_CHAT_MODE,
          }),
          terminal: normalizeTerminal(value?.terminal),
          language: normalizeLanguage(value?.language),
          notifications: normalizeNotifications(value?.notifications),
          desktopPet: normalizeDesktopPet(value?.desktopPet),
          appearance: normalizeAppearancePreference(value?.appearance),
          transcript: normalizeTranscript(value?.transcript),
        };
      },
    },
  ),
);

/** Keep the pet's separate renderer and the main Appearance settings in sync. */
export function installRendererPreferenceStorageSync(target: Pick<Window, 'addEventListener' | 'removeEventListener'>): () => void {
  const onStorage = (event: StorageEvent) => {
    if (event.key === 'cairnly:renderer:preferences:v1' && event.newValue !== null) {
      void useRendererPreferencesStore.persist.rehydrate();
    }
  };
  target.addEventListener('storage', onStorage as EventListener);
  return () => target.removeEventListener('storage', onStorage as EventListener);
}
