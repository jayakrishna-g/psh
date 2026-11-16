import test from 'node:test';
import assert from 'node:assert/strict';

import {
	artifactPage,
	inlineArtifactAssets,
	isArtifactAssetPath,
	posterArtifactDocument,
} from '../../src/artifact/index.js';

const LOGO = 'data:image/png;base64,iVBORw0KGgo=';
const HERO = 'data:image/jpeg;base64,/9j/4AAQ';
const ASSETS = { 'assets/logo.png': LOGO, 'assets/img/hero.jpg': HERO };

test('asset paths are under assets/, at most a few folders deep, never climbing out', () => {
	assert.ok(isArtifactAssetPath('assets/logo.png'));
	assert.ok(isArtifactAssetPath('assets/img/hero.jpg'));
	assert.ok(!isArtifactAssetPath('logo.png'));
	assert.ok(!isArtifactAssetPath('assets/../secret.png'));
	assert.ok(!isArtifactAssetPath('/assets/logo.png'));
	assert.ok(!isArtifactAssetPath('assets/a/b/c/d/e.png'));
});

test('literal references to an asset point at its URL, the way a static site resolves them', () => {
	const source = [
		'<img src="assets/logo.png" alt="Logo" />',
		"<img src='./assets/img/hero.jpg' />",
		'const bg = `url(assets/img/hero.jpg)`;',
		'.hero { background: url(./assets/img/hero.jpg) }',
		'![Logo](assets/logo.png)',
		'<img src="myassets/logo.png" /> <img src="/x/assets/logo.png" /> <img src="assets/logo.png.bak" />',
		'<img src="assets/missing.png" />',
	].join('\n');

	const inlined = inlineArtifactAssets(source, ASSETS).split('\n');

	assert.equal(inlined[0], `<img src="${LOGO}" alt="Logo" />`);
	assert.equal(inlined[1], `<img src='${HERO}' />`);
	assert.equal(inlined[2], `const bg = \`url(${HERO})\`;`);
	assert.equal(inlined[3], `.hero { background: url(${HERO}) }`);
	assert.equal(inlined[4], `![Logo](${LOGO})`);
	assert.equal(inlined[5], '<img src="myassets/logo.png" /> <img src="/x/assets/logo.png" /> <img src="assets/logo.png.bak" />', 'only whole asset paths');
	assert.equal(inlined[6], '<img src="assets/missing.png" />', 'an unknown asset is left as written');
	assert.equal(inlineArtifactAssets(source, undefined), source);
	assert.equal(inlineArtifactAssets(source, { '../x.png': LOGO }), source, 'only asset paths are ever replaced');
});

test('every artifact page points its asset references at their URLs, keeping each source line', () => {
	const poster = 'export default () => (\n  <img src="assets/logo.png" />\n);';
	const page = posterArtifactDocument(poster, 'T', { assets: ASSETS });
	assert.ok(page.includes(LOGO));
	assert.ok(!page.includes('"assets/logo.png"'));

	const html = artifactPage('html', '<!doctype html><body><img src="assets/logo.png"></body>', 'T', { assets: ASSETS })!;
	assert.match(html, new RegExp(`<img src="${LOGO.replace(/[+/=]/g, '\\$&')}">`));
	assert.equal(inlineArtifactAssets(poster, ASSETS).split('\n').length, 3, 'source lines stay where they were');
});
