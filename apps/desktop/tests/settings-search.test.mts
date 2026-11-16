import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { SETTINGS_SECTIONS } from '../src/shared/settings-sections.ts';
import { SETTINGS_SEARCH_ITEMS, searchSettings, searchText } from '../src/renderer/src/features/settings/lib/settings-search.ts';

const locale = (language: string, namespace: string): Record<string, string> =>
  JSON.parse(readFileSync(new URL(`../../../packages/localization/renderer/${language}/${namespace}.json`, import.meta.url), 'utf8'));

function translator(language: string) {
  const namespaces = new Map<string, Record<string, string>>();
  return (key: string) => {
    const [namespace, name] = key.includes(':') ? key.split(':') : ['settings', key];
    if (!namespaces.has(namespace)) namespaces.set(namespace, locale(language, namespace));
    return namespaces.get(namespace)![name];
  };
}

const english = translator('en');
const sectionLabel = (section: string) => section;

test('every searchable setting has a unique id, a known page and strings in both languages', () => {
  const ids = SETTINGS_SEARCH_ITEMS.map((item) => item.id);
  assert.equal(new Set(ids).size, ids.length, 'ids repeat');
  for (const language of ['en', 'zh-CN']) {
    const translate = translator(language);
    for (const item of SETTINGS_SEARCH_ITEMS) {
      assert.ok((SETTINGS_SECTIONS as readonly string[]).includes(item.section), `${item.id}: ${item.section}`);
      assert.ok(translate(item.title), `${language} lacks ${item.title} (${item.id})`);
      if (item.description) assert.ok(translate(item.description), `${language} lacks ${item.description} (${item.id})`);
    }
  }
});

test('an exact title outranks a title that merely contains the words, which outranks a description match', () => {
  const items = [
    { id: 'described', section: 'terminal', title: 'blink_cursor', description: 'terminal_desc' },
    { id: 'contains', section: 'terminal', title: 'cursor_style' },
    { id: 'exact', section: 'terminal', title: 'scrollback' },
  ] as const;
  const translate = (key: string) => ({
    blink_cursor: 'Blink',
    terminal_desc: 'Scrollback and colours',
    cursor_style: 'Cursor scrollback style',
    scrollback: 'Scrollback',
  })[key]!;
  assert.deepEqual(
    searchSettings('scrollback', items, translate, sectionLabel).map((result) => result.item.id),
    ['exact', 'contains', 'described'],
  );
});

test('every word must match somewhere, in any order and either case', () => {
  const results = searchSettings('THEME dark', SETTINGS_SEARCH_ITEMS, english, sectionLabel);
  assert.equal(results[0]?.item.id, 'theme');
  assert.deepEqual(searchSettings('theme zzz', SETTINGS_SEARCH_ITEMS, english, sectionLabel), []);
  assert.deepEqual(searchSettings('   ', SETTINGS_SEARCH_ITEMS, english, sectionLabel), []);
});

test('search finds a setting by the words of its page and by keywords people type instead', () => {
  const byPage = searchSettings('terminal', SETTINGS_SEARCH_ITEMS, english, (section) => section === 'terminal' ? 'Terminal' : section);
  assert.ok(byPage.some((result) => result.item.id === 'terminal-scrollback'));
  const byKeyword = searchSettings('hotkey', SETTINGS_SEARCH_ITEMS, english, sectionLabel);
  assert.ok(byKeyword.some((result) => result.item.id === 'pet-shortcut'));
});

test('Chinese settings are found by their Chinese titles', () => {
  const chinese = translator('zh-CN');
  const title = chinese('scrollback');
  assert.equal(searchSettings(title, SETTINGS_SEARCH_ITEMS, chinese, sectionLabel)[0]?.item.id, 'terminal-scrollback');
});

test('matching ignores accents and repeated spaces', () => {
  assert.equal(searchText('  Café   Theme '), 'cafe theme');
});

test('more of the words in the title beats the phrase in a description', () => {
  const results = searchSettings('pet shortcut', SETTINGS_SEARCH_ITEMS, english, (section) => section === 'pet' ? 'Pet' : section);
  assert.equal(results[0]?.item.id, 'pet-shortcut');
});
