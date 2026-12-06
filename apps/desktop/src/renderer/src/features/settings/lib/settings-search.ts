import type { SettingsSection } from '@shared/settings-sections';
import { EXPERIMENTAL_FEATURE_SETTINGS } from './experimental-features';
import { ACTION_LABEL_KEYS, type ActionId } from './shortcuts-store';

/**
 * Every setting the Settings search can find, after T3 Code's settings search:
 * a result names the setting and its page, and choosing it opens the page and
 * scrolls to the row whose `searchId` is the item's `id`.
 *
 * `title` and `description` are translation keys (`settings` unless the key
 * names its namespace), so search matches the words on screen in either
 * language; `keywords` adds English words people might type instead. An item
 * with `target: false` names a whole page.
 */
export type SettingsSearchItem = {
  readonly id: string;
  readonly section: SettingsSection;
  readonly title: string;
  readonly description?: string;
  readonly keywords?: string;
  readonly target?: false;
  /** Shown only where custom LLM providers are available. */
};

const item = (
  section: SettingsSection,
  id: string,
  title: string,
  description?: string,
  keywords?: string,
): SettingsSearchItem => ({ id, section, title, description, keywords });

export const SETTINGS_SEARCH_ITEMS: readonly SettingsSearchItem[] = [
  item('account', 'account-profile', 'profile:title', undefined, 'account email profile avatar local'),
  item('account', 'account-cairnly-cloud', 'profile:cairnly_cloud_title', 'profile:cairnly_cloud_desc', 'cairnly cloud connect disconnect sign in sign out log in log out account'),
  item('account', 'account-browser-data', 'profile:browser_data', 'profile:import_chrome_cookies_confirm_body', 'chrome cookies import'),
  item('account', 'account-usage', 'profile:usage', 'profile:disclaimer', 'tokens activity heatmap statistics'),

  item('customization', 'customization-tone', 'customization_tone', 'customization_tone_desc', 'personality style'),
  item('customization', 'custom-instructions', 'customization_custom_instructions', 'customization_custom_instructions_desc', 'system prompt rules'),
  item('customization', 'suggest-next-prompt', 'suggest_next_prompt', 'suggest_next_prompt_desc'),
  item('customization', 'desktop-notifications', 'desktop_notifications', 'desktop_notifications_desc', 'alerts'),

  item('llms', 'default-llm', 'default_llm', 'defaults_desc', 'model'),
  item('llms', 'default-permission-mode', 'default_permission_mode', 'default_permission_mode_desc', 'approve ask bypass plan'),
  item('llms', 'auto-question-timeout', 'auto_question_timeout', 'auto_question_timeout_desc', 'approve for me away goal'),
  item('llms', 'auto-question-wait', 'auto_question_wait', 'auto_question_timeout_result'),
  item('llms', 'automatic-model-fallback', 'automatic_model_fallback', 'automatic_model_fallback_desc'),
  item('llms', 'fallback-model-first', 'fallback_model_first', 'fallback_models_order_desc'),
  item('llms', 'fallback-model-second', 'fallback_model_second', 'fallback_models_order_desc'),
  item('llms', 'context-compaction-percent', 'context_compaction_percent', 'context_compaction_percent_desc', 'context compaction compact summarize window threshold'),
  item('llms', 'context-compaction-tokens', 'context_compaction_tokens', 'context_compaction_tokens_desc', 'context compaction compact summarize token limit threshold'),
  item('llms', 'goal-mode-rounds', 'goal_mode_rounds', 'goal_mode_rounds_desc', 'goal mode rounds budget bound limit autonomous'),
  item('llms', 'goal-mode-tokens', 'goal_mode_tokens', 'goal_mode_tokens_desc', 'goal mode token budget spend bound limit autonomous'),
  item('llms', 'goal-mode-checkin', 'goal_mode_checkin', 'goal_mode_checkin_desc', 'goal mode check in interval waiting background work stuck'),
  item('llms', 'llm-providers', 'llm_providers', 'llm_providers_desc', 'api key openai anthropic openrouter custom'),

  item('appearance', 'theme', 'theme_heading', undefined, 'dark light mode color palette'),
  item('appearance', 'appearance-contrast', 'theme_contrast'),
  item('appearance', 'glass-opacity', 'glass_opacity', undefined, 'transparency blur'),
  item('appearance', 'chat-width', 'chat_width'),
  item('appearance', 'composer-minimize', 'composer_minimize', 'composer_minimize_desc', 'collapse rest scroll composer'),
  item('appearance', 'message-layout', 'message_layout'),
  item('appearance', 'show-tool-icons', 'show_tool_icons', 'show_tool_icons_desc'),
  item('appearance', 'language', 'language', undefined, 'chinese english locale'),
  item('appearance', 'font-interface', 'sans', 'interface_font_desc', 'font text size'),
  item('appearance', 'font-code', 'monospace', 'monospace_font_desc', 'font code size'),
  item('appearance', 'font-chinese', 'font_chinese'),
  item('appearance', 'font-smoothing', 'font_smoothing', undefined, 'antialiasing'),

  item('pet', 'pet-show', 'pet_show', 'pet_show_description', 'cairnling mascot'),
  item('pet', 'pet-display', 'pet_display', 'pet_display_description'),
  item('pet', 'pet-shortcut', 'pet_shortcut', 'pet_shortcut_description', 'hotkey keybinding ghost'),
  item('pet', 'pet-animations', 'pet_animations', 'pet_animations_description', 'motion'),
  item('pet', 'pet-position', 'pet_position', 'pet_position_description'),
  item('pet', 'pet-character', 'pet_character', 'pet_character_description', 'codex import'),

  item('terminal', 'terminal-session-lifetime', 'session_lifetime_default'),
  item('terminal', 'terminal-font-size', 'font_size', undefined, 'terminal'),
  item('terminal', 'terminal-line-height', 'line_height', undefined, 'terminal'),
  item('terminal', 'terminal-scrollback', 'scrollback', undefined, 'terminal history'),
  item('terminal', 'terminal-cursor-style', 'cursor_style', undefined, 'terminal'),
  item('terminal', 'terminal-blink-cursor', 'blink_cursor', undefined, 'terminal'),
  item('terminal', 'terminal-confirm-paste', 'confirm_multi_line_paste', undefined, 'terminal'),
  item('terminal', 'terminal-confirm-kill', 'confirm_kill_running', undefined, 'terminal'),

  ...(Object.keys(ACTION_LABEL_KEYS) as ActionId[]).map((id) =>
    item('shortcuts', `shortcut-${id}`, ACTION_LABEL_KEYS[id], undefined, 'shortcut hotkey keybinding'),
  ),

  item('recycle-bin', 'recycle-bin-chats', 'recycle_bin_chats', 'recycle_bin_desc', 'archive trash restore deleted'),
  item('recycle-bin', 'recycle-bin-projects', 'recycle_bin_projects', undefined, 'archive trash restore deleted'),

  { ...item('memory', 'memory', 'memory', 'memory_desc'), target: false },

  item('integrations', 'gitlab-instance-url', 'gitlab_instance_url', 'gitlab_instance_url_desc', 'mr hub merge request'),
  item('integrations', 'gitlab-api-key', 'gitlab_api_key', undefined, 'token mr hub'),

  { ...item('runtime-manager', 'runtime-manager', 'runtime_manager', 'runtime_manager_desc', 'server restart'), target: false },
  { ...item('logs', 'logs', 'logs_title', 'logs_desc', 'debug'), target: false },
  { ...item('storage', 'storage', 'storage_title', 'storage_desc_short', 'disk space cleanup'), target: false },

  ...EXPERIMENTAL_FEATURE_SETTINGS.map(({ id, labelKey, descriptionKey }) =>
    item('experimental', `experimental-${id}`, labelKey, descriptionKey, 'experimental'),
  ),

  item('advanced', 'developer-tools', 'developer', 'developer_desc'),
  item('advanced', 'gateway-request-compression', 'request_compression', 'request_compression_desc', 'network gzip'),
  item('advanced', 'gateway-request-delta', 'request_delta', 'request_delta_desc', 'network'),
  item('advanced', 'chat-recovery', 'chat_recovery_title', undefined, 'repair index'),
];

/** Case- and accent-insensitive text for matching. */
export function searchText(value: string): string {
  return value.normalize('NFKD').replace(/\p{Diacritic}/gu, '').toLocaleLowerCase().replace(/\s+/g, ' ').trim();
}

export type SettingsSearchResult = { item: SettingsSearchItem; title: string; sectionLabel: string };

/**
 * The items every word of `query` matches, best first: an exact title, then a
 * title that starts with the query, contains it, or contains every word, then
 * matches elsewhere, those with more of the words in their title first
 * (T3 Code's ranking, with that tiebreak).
 */
export function searchSettings(
  query: string,
  items: readonly SettingsSearchItem[],
  translate: (key: string) => string,
  sectionLabel: (section: SettingsSection) => string,
): SettingsSearchResult[] {
  const needle = searchText(query);
  if (!needle) return [];
  const words = needle.split(' ');
  return items
    .flatMap((candidate, index) => {
      const title = translate(candidate.title);
      const page = sectionLabel(candidate.section);
      const normalizedTitle = searchText(title);
      const fields = [
        normalizedTitle,
        searchText(page),
        candidate.description ? searchText(translate(candidate.description)) : '',
        searchText(candidate.keywords ?? ''),
      ];
      if (!words.every((word) => fields.some((field) => field.includes(word)))) return [];
      const rank = normalizedTitle === needle ? 4
        : normalizedTitle.startsWith(needle) ? 3
          : normalizedTitle.includes(needle) ? 2
            : words.every((word) => normalizedTitle.includes(word)) ? 1
              : 0;
      // Below those, more of the words in the title wins, then the whole
      // phrase elsewhere: "pet shortcut" finds the Pet page's shortcut before
      // a description that mentions one.
      const titleWords = words.filter((word) => normalizedTitle.includes(word)).length;
      const phrase = fields.some((field) => field.includes(needle)) ? 1 : 0;
      return [{ result: { item: candidate, title, sectionLabel: page }, rank, titleWords, phrase, index }];
    })
    .sort((a, b) => b.rank - a.rank || b.titleWords - a.titleWords || b.phrase - a.phrase || a.index - b.index)
    .map(({ result }) => result);
}
