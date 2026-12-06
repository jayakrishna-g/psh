import { build } from 'esbuild';
import { writeFileSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const CLI_ROOT = dirname(fileURLToPath(import.meta.url));
process.chdir(CLI_ROOT);

// react-devtools-core is an optional dev-only import in ink.
// Provide an empty module so the bundle doesn't fail at build or runtime.
const emptyDevtools = {
  name: 'empty-react-devtools',
  setup(build) {
    build.onResolve({ filter: /^react-devtools-core$/ }, () => ({
      path: 'react-devtools-core',
      namespace: 'empty-devtools',
    }));
    build.onLoad({ filter: /.*/, namespace: 'empty-devtools', }, () => ({
      contents: 'export default undefined;',
      loader: 'js',
    }));
  },
};

// Some bundled CJS deps (signal-exit, etc.) use require() for Node built-ins.
// ESM bundles need a require shim for these to work.
const requireBanner =
  "import { createRequire as __createRequire } from 'module'; const require = __createRequire(import.meta.url);";

// Pin esbuild's working dir to this package regardless of the caller's cwd —
// `node apps/cli/build.mjs` from the repo root must behave like `npm run build`
// from cli/.
const esbuildCommon = { absWorkingDir: CLI_ROOT };

await build({
  ...esbuildCommon,
  entryPoints: ['src/index.tsx'],
  bundle: true,
  platform: 'node',
  format: 'esm',
  outfile: 'dist/index.js',
  target: 'node20',
  jsx: 'automatic',
  external: ['cairnly-runtime-bindings', 'cairnly-runtime-bindings/*'],
  plugins: [emptyDevtools],
  banner: { js: requireBanner },
});

// Ensure a single shebang on the very first line
const content = readFileSync('dist/index.js', 'utf8');
const cleaned = content.replace(/^#!.*\n/gm, '');
writeFileSync('dist/index.js', '#!/usr/bin/env node\n' + cleaned);
