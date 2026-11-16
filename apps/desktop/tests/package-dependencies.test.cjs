const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const pkg = JSON.parse(readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));

const runtimeDependencies = [
  '@modelcontextprotocol/sdk',
  'async-mutex',
  'electron-context-menu',
  'electron-log',
  'electron-store',
  'electron-unhandled',
  'electron-updater',
  'electron-window-state',
  'express',
  'fix-path',
  'globby',
  // Shared Ky transport (src/shared/http.ts) also runs in the main process.
  'ky',
  'node-pty',
  // Bookmark HTML is parsed in Electron main without executing its markup.
  'parse5',
  'socks',
  'sql.js',
  'which',
  // Electron main externalizes ws so its optional native accelerators stay optional.
  'ws',
  'zod',
  'zod-runtime-bindings',
];

const rendererOnlyDependencies = [
  '@base-ui/react',
  '@fontsource-variable/geist',
  '@fontsource-variable/space-grotesk',
  '@fontsource-variable/inter',
  '@fontsource-variable/ibm-plex-sans',
  '@fontsource-variable/dm-sans',
  '@fontsource-variable/manrope',
  '@fontsource-variable/figtree',
  '@fontsource-variable/source-code-pro',
  '@fontsource-variable/cascadia-code',
  '@fontsource/ibm-plex-mono',
  '@fontsource/lxgw-wenkai',
  '@lexical/react',
  '@mcp-ui/client',
  '@tanstack/react-router',
  '@xterm/xterm',
  'chart.js',
  'dockview',
  'dompurify',
  'framer-motion',
  'i18next',
  'jszip',
  'katex',
  'lexical',
  'lottie-react',
  'lucide-react',
  'monaco-editor',
  'pele',
  'posthog-js',
  'pptxviewjs',
  'react-colorful',
  'react-icons',
  'rxjs',
  'streamdown',
  'zustand',
];

test('desktop production dependencies only include main-process runtime packages', () => {
  assert.deepEqual(Object.keys(pkg.dependencies).sort(), runtimeDependencies);
});

test('renderer-only packages stay in devDependencies so electron-builder does not ship them raw', () => {
  for (const dep of rendererOnlyDependencies) {
    assert.equal(pkg.dependencies?.[dep], undefined, `${dep} must not be packaged as a production dependency`);
    assert.ok(pkg.devDependencies?.[dep], `${dep} must remain available to the renderer build`);
  }
});
