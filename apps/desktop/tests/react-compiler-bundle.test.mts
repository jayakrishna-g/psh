import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { transformAsync } from '@babel/core';
import { REACT_COMPILER_OPTIONS } from '../react-compiler.ts';
// @ts-expect-error -- plain ESM build script without types
import { verifyReactCompilerBundle } from '../../../scripts/verify-react-compiler-bundle.mjs';

// The static `<span>` is cached behind the compiler's sentinel (a value with no dependencies).
const COMPONENT = 'export function Greeting({ name }) { return <p className="greeting">Hello {name}<span>!</span></p>; }';

async function compile(withCompiler: boolean): Promise<string> {
  const result = await transformAsync(COMPONENT, {
    filename: 'greeting.jsx',
    babelrc: false,
    configFile: false,
    parserOpts: { plugins: ['jsx'] },
    plugins: withCompiler ? [['babel-plugin-react-compiler', REACT_COMPILER_OPTIONS]] : [],
  });
  return result!.code!;
}

/** A built renderer: `out/renderer/index.html` loading `assets/entry.js`, plus a lazy chunk. */
function renderer(entry: string, chunk: string): { assets: string; dispose: () => void } {
  const root = mkdtempSync(join(tmpdir(), 'react-compiler-bundle-'));
  const assets = join(root, 'assets');
  mkdirSync(assets);
  writeFileSync(join(root, 'index.html'), '<script type="module" crossorigin src="./assets/entry.js"></script>');
  writeFileSync(join(assets, 'entry.js'), entry);
  writeFileSync(join(assets, 'lazy.js'), chunk);
  return { assets, dispose: () => rmSync(root, { recursive: true, force: true }) };
}

test('a renderer built with the React Compiler passes', async () => {
  const compiled = await compile(true);
  const built = renderer(compiled, compiled);
  try {
    const result = verifyReactCompilerBundle(built.assets, { minimum: 2 });
    assert.equal(result.compiledCaches, 2);
    assert.equal(result.entryCaches, 1);
  } finally {
    built.dispose();
  }
});

test('a renderer built without the React Compiler fails the build', async () => {
  const plain = await compile(false);
  const built = renderer(plain, plain);
  try {
    assert.throws(() => verifyReactCompilerBundle(built.assets, { minimum: 1 }), /0 React Compiler caches.*electron\.vite\.config\.ts/);
  } finally {
    built.dispose();
  }
});

test('too few compiled caches, or an uncompiled app shell, fail the build', async () => {
  const [compiled, plain] = await Promise.all([compile(true), compile(false)]);
  const sparse = renderer(compiled, plain);
  const shellless = renderer(plain, compiled.repeat(3));
  try {
    assert.throws(() => verifyReactCompilerBundle(sparse.assets, { minimum: 2 }), /has 1 React Compiler caches, fewer than 2/);
    assert.throws(() => verifyReactCompilerBundle(shellless.assets, { minimum: 1 }), /entry chunk \.\/assets\/entry\.js has no React Compiler output/);
  } finally {
    sparse.dispose();
    shellless.dispose();
  }
});
