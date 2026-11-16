import test from 'node:test';
import assert from 'node:assert/strict';

import {
	buildComposerLayout,
	suggestionSectionTitle,
} from '../src/tui/composer.js';

test('buildComposerLayout switches to compact layout for small terminals', () => {
	const compact = buildComposerLayout({ columns: 54, rows: 16 });

	assert.equal(compact.compact, true);
	assert.equal(compact.statusDirection, 'column');
	assert.ok(compact.inputMaxLines <= 3);
	assert.ok(compact.suggestionLimit <= 5);
	assert.equal(compact.showSuggestionHelp, false);
});

test('buildComposerLayout uses more terminal capacity on larger terminals', () => {
	const compact = buildComposerLayout({ columns: 54, rows: 16 });
	const wide = buildComposerLayout({ columns: 140, rows: 48 });

	assert.equal(wide.compact, false);
	assert.equal(wide.statusDirection, 'row');
	assert.equal(wide.showSuggestionHelp, true);
	assert.ok(wide.inputMaxLines > compact.inputMaxLines);
	assert.ok(wide.suggestionLimit > compact.suggestionLimit);
	assert.ok(wide.descriptionWidth > compact.descriptionWidth);
});

test('suggestionSectionTitle labels files, skills, and command groups', () => {
	assert.equal(
		suggestionSectionTitle('Attach @rea', [
			{ label: '@README.md', value: '@README.md', kind: 'file' },
		]),
		'Files',
	);
	assert.equal(
		suggestionSectionTitle('/w', [
			{ label: '/writer', value: '/writer ', kind: 'skill', keepOpen: true },
		]),
		'Skills',
	);
	assert.equal(
		suggestionSectionTitle('/', [
			{ label: '/help', value: '/help', kind: 'command' },
			{ label: '/writer', value: '/writer ', kind: 'skill', keepOpen: true },
		]),
		'Commands and Skills',
	);
	assert.equal(
		suggestionSectionTitle('/model ', [
			{ label: 'default', value: '/model default', kind: 'model' },
		]),
		'Models',
	);
});
