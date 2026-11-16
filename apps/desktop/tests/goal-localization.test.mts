import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

/**
 * Every `t('goal_…')` the goal surfaces call has to exist in every locale.
 *
 * i18next returns the key itself when a translation is missing, so a typo or a
 * forgotten entry does not throw — it ships a toast reading `goal_none` and a
 * pill reading `goal_pill_rounds`. That is exactly how the first cut of this
 * feature shipped eleven unresolvable keys, and nothing caught it.
 */

const root = new URL('../', import.meta.url);
const SOURCES = [
	'src/renderer/src/features/chat/components/chat-input-composer.tsx',
	'src/renderer/src/features/chat/components/chat-shell/goal-composer-pill.tsx',
	'src/renderer/src/features/chat/components/chat-shell/goal-edit-dialog.tsx',
	'src/renderer/src/features/chat/hooks/use-goal-transcript-strings.ts',
];
const LOCALES = ['en', 'zh-CN'];

function referencedKeys(): Set<string> {
	const keys = new Set<string>();
	for (const file of SOURCES) {
		const src = readFileSync(new URL(file, root), 'utf8');
		for (const m of src.matchAll(/t\('(goal_[a-z_]+)'/g)) keys.add(m[1]);
	}
	return keys;
}

function locale(name: string): Record<string, string> {
	return JSON.parse(
		readFileSync(new URL(`../../packages/localization/renderer/${name}/chat.json`, root), 'utf8'),
	);
}

test('every goal string the code asks for exists in every locale', () => {
	const keys = [...referencedKeys()].sort();
	assert.ok(keys.length >= 20, `expected the goal surfaces to use many keys, found ${keys.length}`);

	for (const name of LOCALES) {
		const strings = locale(name);
		const missing = keys.filter((key) => !(key in strings));
		assert.deepEqual(missing, [], `${name} is missing: ${missing.join(', ')}`);
	}
});

test('no goal string is defined but never used', () => {
	// The other direction: a key left behind after a rename is dead weight that
	// reads as coverage.
	const keys = referencedKeys();
	for (const name of LOCALES) {
		const unused = Object.keys(locale(name))
			.filter((key) => key.startsWith('goal_') && !keys.has(key))
			.sort();
		assert.deepEqual(unused, [], `${name} defines unused: ${unused.join(', ')}`);
	}
});

test('the locales agree on which goal strings exist', () => {
	const [en, zh] = LOCALES.map((name) => Object.keys(locale(name)).filter((k) => k.startsWith('goal_')).sort());
	assert.deepEqual(en, zh, 'a goal string exists in one locale but not the other');
});

test('every goal string keeps its interpolation placeholders across locales', () => {
	// `{{objective}}` dropped in translation renders an empty gap rather than
	// failing, so the condition silently vanishes from the toast.
	const en = locale('en');
	const zh = locale('zh-CN');
	for (const key of Object.keys(en).filter((k) => k.startsWith('goal_'))) {
		const placeholders = (text: string) => [...text.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]).sort();
		assert.deepEqual(placeholders(zh[key] ?? ''), placeholders(en[key]), key);
	}
});
