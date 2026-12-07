// One ESLint config for every JavaScript/TypeScript workspace (apps/desktop,
// apps/cli, apps/vscode-extension, packages/runtime-bindings) and the repo's own
// scripts and tests. Violations that predate it are recorded in
// eslint-suppressions.json, so only new ones fail `pnpm lint`; see
// docs/flows/desktop-runtime/ci-coverage.md.
import js from '@eslint/js';
import { defineConfig, globalIgnores } from 'eslint/config';
import reactHooks from 'eslint-plugin-react-hooks';
import reactRefresh from 'eslint-plugin-react-refresh';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default defineConfig([
  // Build output, downloaded binaries and generated code; apps/runtime and
  // packages/sdk are Python. packages/runtime-bundle/, docs/ and the agent skill folders are
  // content shipped to or read by agents, not workspace code.
  // The dot-directories are caches a dev checkout creates (downloaded wheels,
  // generated payloads, npm's cache) and are in .gitignore; ESLint does not
  // read .gitignore, so linting them reports errors in third-party files the
  // repo does not own.
  globalIgnores([
    '**/node_modules/',
    '**/dist/',
    '**/out/',
    '**/release/',
    'artifacts/',
    'apps/runtime/',
    'packages/sdk/',
    'packages/runtime-bindings/runtime-bin/',
    'apps/desktop/resources/',
    'apps/desktop/build/*',
    '!apps/desktop/build/*.cjs',
    'packages/runtime-bundle/',
    'docs/',
    '.psh/',
    '.agents/',
    '.turbo/',
    '**/routeTree.gen.ts',
    // Transient files tools write while a build or test runs; turbo lints in
    // parallel with builds and tests.
    '**/electron.vite.config.*.mjs',
    '**/*.timestamp-*.mjs',
    '**/.tmp-*/',
    '**/.uv-cache/',
    '**/.npm-cache/',
    '**/.ruff_cache/',
    '**/.generated/',
  ]),
  {
    files: ['**/*.{js,mjs,cjs,ts,tsx,mts,cts}'],
    extends: [js.configs.recommended],
  },
  // Plain JavaScript here is Node scripts and build config. TypeScript files
  // need no globals: typescript-eslint turns no-undef off for them, and tsc
  // checks undeclared names against each project's lib and types.
  {
    files: ['**/*.{js,mjs,cjs}'],
    languageOptions: { globals: globals.node },
  },
  {
    files: ['**/*.cjs'],
    languageOptions: { sourceType: 'commonjs' },
  },
  {
    files: ['**/*.{ts,tsx,mts,cts}'],
    extends: [tseslint.configs.recommended, reactHooks.configs.flat.recommended],
  },
  // The two browser renderers, both bundled by Vite with fast refresh.
  {
    files: ['apps/desktop/src/renderer/**/*.{ts,tsx}', 'apps/vscode-extension/webview-ui/**/*.{ts,tsx}'],
    extends: [reactRefresh.configs.vite],
  },
]);
