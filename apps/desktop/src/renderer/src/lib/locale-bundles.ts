/**
 * The renderer's translation bundles: English inline as the fallback,
 * Chinese loaded on demand.
 *
 * Kept apart from i18n.ts so a dev edit to a locale file stops here. This
 * module accepts its own hot updates and swaps the edited strings into
 * i18next. Left to propagate, the update would re-run every module that
 * imports i18n, module-level registries (the chat dock's, for one) included,
 * while the components that filled them stay mounted and never register
 * again, so chat navigation would quietly stop working until a reload.
 */

import i18n from 'i18next';
import type { ViteHotContext } from 'vite/types/hot.d.ts';

import enCommon from '../../../../../../packages/localization/renderer/en/common.json';
import enSidebar from '../../../../../../packages/localization/renderer/en/sidebar.json';
import enSettings from '../../../../../../packages/localization/renderer/en/settings.json';
import enChat from '../../../../../../packages/localization/renderer/en/chat.json';
import enDialogs from '../../../../../../packages/localization/renderer/en/dialogs.json';
import enErrors from '../../../../../../packages/localization/renderer/en/errors.json';
import enWorkspace from '../../../../../../packages/localization/renderer/en/workspace.json';
import enMarketplace from '../../../../../../packages/localization/renderer/en/marketplace.json';
import enOnboarding from '../../../../../../packages/localization/renderer/en/onboarding.json';
import enAuth from '../../../../../../packages/localization/renderer/en/auth.json';
import enDeveloper from '../../../../../../packages/localization/renderer/en/developer.json';
import enNotifications from '../../../../../../packages/localization/renderer/en/notifications.json';
import enProfile from '../../../../../../packages/localization/renderer/en/profile.json';
import enBots from '../../../../../../packages/localization/renderer/en/bots.json';

declare global {
  interface ImportMeta {
    /** Vite's HMR API; absent from production builds. */
    readonly hot?: ViteHotContext;
  }
}

export const NAMESPACES = ['common', 'sidebar', 'settings', 'chat', 'dialogs', 'errors', 'workspace', 'marketplace', 'onboarding', 'auth', 'developer', 'notifications', 'profile', 'bots'] as const;
export type I18nNamespace = (typeof NAMESPACES)[number];

export const EN_BUNDLES: Record<I18nNamespace, object> = {
  common: enCommon,
  sidebar: enSidebar,
  settings: enSettings,
  chat: enChat,
  dialogs: enDialogs,
  errors: enErrors,
  workspace: enWorkspace,
  marketplace: enMarketplace,
  onboarding: enOnboarding,
  auth: enAuth,
  developer: enDeveloper,
  notifications: enNotifications,
  profile: enProfile,
  bots: enBots,
};

export async function loadChineseBundles(): Promise<Record<I18nNamespace, object>> {
  const [
    zhCommon,
    zhSidebar,
    zhSettings,
    zhChat,
    zhDialogs,
    zhErrors,
    zhWorkspace,
    zhMarketplace,
    zhOnboarding,
    zhAuth,
    zhDeveloper,
    zhNotifications,
    zhProfile,
    zhBots,
  ] = await Promise.all([
    import('../../../../../../packages/localization/renderer/zh-CN/common.json'),
    import('../../../../../../packages/localization/renderer/zh-CN/sidebar.json'),
    import('../../../../../../packages/localization/renderer/zh-CN/settings.json'),
    import('../../../../../../packages/localization/renderer/zh-CN/chat.json'),
    import('../../../../../../packages/localization/renderer/zh-CN/dialogs.json'),
    import('../../../../../../packages/localization/renderer/zh-CN/errors.json'),
    import('../../../../../../packages/localization/renderer/zh-CN/workspace.json'),
    import('../../../../../../packages/localization/renderer/zh-CN/marketplace.json'),
    import('../../../../../../packages/localization/renderer/zh-CN/onboarding.json'),
    import('../../../../../../packages/localization/renderer/zh-CN/auth.json'),
    import('../../../../../../packages/localization/renderer/zh-CN/developer.json'),
    import('../../../../../../packages/localization/renderer/zh-CN/notifications.json'),
    import('../../../../../../packages/localization/renderer/zh-CN/profile.json'),
    import('../../../../../../packages/localization/renderer/zh-CN/bots.json'),
  ]);

  return {
    common: zhCommon.default,
    sidebar: zhSidebar.default,
    settings: zhSettings.default,
    chat: zhChat.default,
    dialogs: zhDialogs.default,
    errors: zhErrors.default,
    workspace: zhWorkspace.default,
    marketplace: zhMarketplace.default,
    onboarding: zhOnboarding.default,
    auth: zhAuth.default,
    developer: zhDeveloper.default,
    notifications: zhNotifications.default,
    profile: zhProfile.default,
    bots: zhBots.default,
  };
}

type LocaleBundlesModule = {
  EN_BUNDLES: Record<I18nNamespace, object>;
  loadChineseBundles: typeof loadChineseBundles;
};

if (import.meta.hot) {
  // Self-accepting stops a locale file's update here: this module re-runs with
  // the new strings, and the callback swaps them in.
  import.meta.hot.accept(async (next) => {
    const bundles = next as unknown as LocaleBundlesModule | undefined;
    if (!bundles) return;
    for (const ns of NAMESPACES) i18n.addResourceBundle('en', ns, bundles.EN_BUNDLES[ns], true, true);
    // Chinese loads on demand; a bundle not loaded yet arrives fresh when it is.
    if (i18n.hasResourceBundle('zh-CN', 'common')) {
      const chinese = await bundles.loadChineseBundles();
      for (const ns of NAMESPACES) i18n.addResourceBundle('zh-CN', ns, chinese[ns], true, true);
    }
    // Re-render what reads translations.
    await i18n.changeLanguage(i18n.language);
  });
}
