import test from 'node:test';
import assert from 'node:assert/strict';

import {
	REACT_ARTIFACT_PACKAGES,
	bareImports,
	reactArtifactDocument,
	reactArtifactImportMap,
} from '../../src/artifact/react-document.js';

const COMPONENT = `
import React, { useState } from 'react';
import { BarChart, Bar } from "recharts";
import sum from 'lodash/sum';
import { motion } from 'framer-motion';
import { format } from '@scope/pkg/sub';
import Local from './local';
import remote from 'https://esm.sh/cairnly';
const lazy = () => import('d3');
export default function App() { const [n] = useState(sum([1, 2])); return <BarChart>{n}</BarChart>; }
`;

test('bare imports are found, relative and URL imports are not', () => {
	assert.deepEqual(bareImports(COMPONENT), ['@scope/pkg/sub', 'd3', 'framer-motion', 'lodash/sum', 'react', 'recharts']);
});

test('one React, and every other package from esm.sh with React kept external', () => {
	const imports = reactArtifactImportMap(COMPONENT);
	const react = `https://esm.sh/react@${REACT_ARTIFACT_PACKAGES.react}`;

	assert.equal(imports.react, react);
	assert.equal(imports['react/jsx-runtime'], `${react}/jsx-runtime`);
	assert.equal(imports['react-dom/client'], `https://esm.sh/react-dom@${REACT_ARTIFACT_PACKAGES['react-dom']}/client?external=react`);
	assert.equal(imports.recharts, `https://esm.sh/recharts@${REACT_ARTIFACT_PACKAGES.recharts}?external=react,react-dom`);
	assert.equal(imports['lodash/sum'], `https://esm.sh/lodash@${REACT_ARTIFACT_PACKAGES.lodash}/sum?external=react,react-dom`);
	// Unpinned packages resolve to esm.sh's latest; scoped names keep their scope.
	assert.equal(imports['@scope/pkg/sub'], 'https://esm.sh/@scope/pkg/sub?external=react,react-dom');
	assert.equal(imports['./local'], undefined);
	for (const url of Object.values(imports)) assert.match(url, /^https:\/\/esm\.sh\//);
});

test('the document carries the import map, Tailwind and the source, safely escaped', () => {
	const source = 'export default () => <p>{"</script><script>alert(1)</script>"}</p>;';
	const html = reactArtifactDocument(source, 'A <b>"title"</b>');

	assert.match(html, /^<!doctype html>/);
	assert.match(html, /<script type="importmap">\{"imports":\{"react":"https:\/\/esm\.sh\/react@/);
	assert.match(html, /<script src="https:\/\/cdn\.tailwindcss\.com"><\/script>/);
	assert.match(html, /<title>A &#60;b&#62;&#34;title&#34;&#60;\/b&#62;<\/title>/);
	// The source is embedded as JSON; nothing in it can close the script early.
	assert.equal(html.match(/<\/script>/g)?.length, 3);
	assert.ok(html.includes(JSON.stringify(source).replace(/</g, '\\u003c')));
	assert.match(html, /must export a component as its default export/);
});
