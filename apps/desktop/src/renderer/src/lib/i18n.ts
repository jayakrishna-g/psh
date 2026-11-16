/**
 * i18n initialization for the desktop renderer.
 *
 * - English resources are imported synchronously as the fallback language,
 *   Chinese resources loaded on demand (both in locale-bundles.ts, which also
 *   hot-swaps edited strings in dev).
 * - Language priority: renderer preferences, then system/browser locale.
 */

import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';
import {
  useRendererPreferencesStore,
  type UiLanguagePreference,
} from '@/state/preferences-store';
import {
  EN_BUNDLES,
  NAMESPACES,
  loadChineseBundles,
  type I18nNamespace,
} from './locale-bundles';

export { NAMESPACES, type I18nNamespace };

// ── Helpers ─────────────────────────────────────────────────────────────────

function isChineseLocale(locale: string): boolean {
  const lower = locale.toLowerCase();
  return lower.startsWith('zh') || lower === 'zh-cn' || lower === 'zh-hans';
}

function resolveLocale(locale: string): 'en' | 'zh-CN' {
  return isChineseLocale(locale) ? 'zh-CN' : 'en';
}

function resolveLanguagePreference(preference: UiLanguagePreference): 'en' | 'zh-CN' {
  if (preference !== 'auto') {
    return preference;
  }
  return resolveLocale(
    typeof navigator === 'undefined' ? 'en' : navigator.language || 'en',
  );
}

function detectLocale(): 'en' | 'zh-CN' {
  return resolveLanguagePreference(useRendererPreferencesStore.getState().language);
}

// ── Initialize i18n ─────────────────────────────────────────────────────────

async function initI18n(): Promise<typeof i18n> {
  const locale = detectLocale();

  await i18n.use(initReactI18next).init({
    lng: locale,
    fallbackLng: 'en',
    defaultNS: 'common',
    ns: [...NAMESPACES],
    resources: { en: EN_BUNDLES },
    interpolation: {
      escapeValue: false,
    },
    react: {
      useSuspense: false,
    },
  });

  // Load Chinese resources only when needed.
  if (locale === 'zh-CN') {
    try {
      const zhResources = await loadChineseBundles();
      for (const ns of NAMESPACES) {
        i18n.addResourceBundle('zh-CN', ns, zhResources[ns], true, true);
      }
      await i18n.changeLanguage('zh-CN');
    } catch {
      /* Fall back to English if Chinese resources fail to load. */
    }
  }

  return i18n;
}

// ── Exports ─────────────────────────────────────────────────────────────────

/** Resolves once i18n is initialized. main.tsx awaits this before rendering. */
export const i18nReady = initI18n();

async function ensureLanguageResources(lang: 'en' | 'zh-CN'): Promise<void> {
  if (lang === 'zh-CN') {
    try {
      if (!i18n.hasResourceBundle('zh-CN', 'common')) {
        const zhResources = await loadChineseBundles();
        for (const ns of NAMESPACES) {
          i18n.addResourceBundle('zh-CN', ns, zhResources[ns], true, true);
        }
      }
    } catch {
      /* Fall back to English. */
    }
  }
}

/** Switch the app language at runtime. */
export async function changeAppLanguage(preference: UiLanguagePreference): Promise<void> {
  const lang = resolveLanguagePreference(preference);
  await ensureLanguageResources(lang);
  await i18n.changeLanguage(lang);
}

export default i18n;
