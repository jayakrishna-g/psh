#!/usr/bin/env node

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const REQUIRED_PIERRE_THEMES = ['pierre-dark', 'pierre-light'];

function listJavaScriptFiles(directory) {
  const files = [];
  for (const entry of readdirSync(directory)) {
    const path = resolve(directory, entry);
    if (statSync(path).isDirectory()) {
      files.push(...listJavaScriptFiles(path));
    } else if (entry.endsWith('.js')) {
      files.push(path);
    }
  }
  return files;
}

/**
 * Verify the compiled renderer contains the actual Pierre theme payloads.
 * A theme name in Pierre's dynamic import map is insufficient: when its
 * optional theme peer is absent, Vite can emit a valid but empty module.
 */
export function verifyPierreThemeBundle(assetsDirectory) {
  const resolvedAssetsDirectory = resolve(assetsDirectory);
  const javascriptFiles = listJavaScriptFiles(resolvedAssetsDirectory);
  const missingThemes = REQUIRED_PIERRE_THEMES.filter((themeName) => {
    const payloadMarker = `{"name":"${themeName}"`;
    return !javascriptFiles.some((file) => readFileSync(file, 'utf8').includes(payloadMarker));
  });

  if (missingThemes.length > 0) {
    throw new Error(
      `Renderer bundle is missing Pierre theme payloads: ${missingThemes.join(', ')}. `
      + 'Do not package theme-name-only loaders or empty optional-peer modules.',
    );
  }

  return {
    assetsDirectory: resolvedAssetsDirectory,
    themes: [...REQUIRED_PIERRE_THEMES],
  };
}

const invokedPath = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : null;
if (invokedPath === import.meta.url) {
  const assetsDirectory = process.argv[2] ?? resolve('apps/desktop/out/renderer/assets');
  const result = verifyPierreThemeBundle(assetsDirectory);
  console.log(`Verified renderer themes: ${result.themes.join(', ')}`);
}
