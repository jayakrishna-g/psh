#!/usr/bin/env node

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * A compiled component caches each value that has no dependencies (static JSX,
 * a handler that reads only refs and setters) in a slot it checks against this
 * sentinel on first render. The string survives minification, and React 18
 * itself never contains it, so a renderer built without the compiler has none.
 */
const SENTINEL = 'react.memo_cache_sentinel';

/**
 * Fewer compiled caches than this means the compiler stopped covering most of
 * the renderer (the bundle had ~970 when this check was added).
 */
export const MIN_COMPILED_CACHES = 500;

function listJavaScriptFiles(directory) {
  const files = [];
  for (const entry of readdirSync(directory)) {
    const path = resolve(directory, entry);
    if (statSync(path).isDirectory()) files.push(...listJavaScriptFiles(path));
    else if (entry.endsWith('.js')) files.push(path);
  }
  return files;
}

function countSentinels(source) {
  return source.split(SENTINEL).length - 1;
}

/**
 * Verify the built renderer is React Compiler output, so dropping the Babel
 * plugin from electron.vite.config.ts (or a plugin upgrade that stops
 * compiling) fails the build instead of shipping an unmemoized app. The
 * coverage test (tests/react-compiler-coverage.test.mts) checks the source;
 * this checks what ships.
 */
export function verifyReactCompilerBundle(assetsDirectory, { minimum = MIN_COMPILED_CACHES } = {}) {
  const resolvedAssetsDirectory = resolve(assetsDirectory);
  const files = listJavaScriptFiles(resolvedAssetsDirectory);
  const compiledCaches = files.reduce((total, file) => total + countSentinels(readFileSync(file, 'utf8')), 0);

  // The page's own entry chunk holds the app shell (layout, sidebar, providers).
  const html = resolve(dirname(resolvedAssetsDirectory), 'index.html');
  const entry = existsSync(html)
    ? readFileSync(html, 'utf8').match(/<script[^>]+type="module"[^>]+src="([^"]+)"/)?.[1]
    : undefined;
  const entryFile = entry ? resolve(dirname(html), entry) : null;
  const entryCaches = entryFile && existsSync(entryFile) ? countSentinels(readFileSync(entryFile, 'utf8')) : null;

  const problems = [];
  if (compiledCaches < minimum) {
    problems.push(`the renderer bundle has ${compiledCaches} React Compiler caches, fewer than ${minimum}`);
  }
  if (entryCaches === 0) problems.push(`its entry chunk ${entry} has no React Compiler output`);
  if (problems.length > 0) {
    throw new Error(`${problems.join('; ')}. Is babel-plugin-react-compiler still applied to the renderer in electron.vite.config.ts?`);
  }

  return { assetsDirectory: resolvedAssetsDirectory, compiledCaches, entryCaches };
}

const invokedPath = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : null;
if (invokedPath === import.meta.url) {
  const result = verifyReactCompilerBundle(process.argv[2] ?? resolve('apps/desktop/out/renderer/assets'));
  console.log(`Verified React Compiler output: ${result.compiledCaches} compiled caches`
    + (result.entryCaches === null ? '' : `, ${result.entryCaches} in the entry chunk`));
}
