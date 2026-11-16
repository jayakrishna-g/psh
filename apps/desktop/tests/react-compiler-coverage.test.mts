/**
 * The React Compiler (react-compiler.ts) memoizes every renderer component
 * and hook it can prove follows the rules of React, and silently leaves the
 * rest unoptimized: a ref read during render, a `try` with `finally`, a
 * setState during render, a function marked 'use no memo'. T3 Code fails on
 * any such skip; this renderer started with some, so this ratchet keeps them
 * from coming back: the functions each renderer file has skipped must be the
 * ones react-compiler-coverage.json lists for it, by name (absent means none).
 * Fixing one component cannot pay for breaking another.
 *
 * A new skip fails here with the compiler's reason: rewrite the code so it
 * compiles (plain uses of a value before the hook, no ref reads in render,
 * `settle()` from lib/settle.ts instead of `try`/`finally`). Fixing one also
 * fails, naming the entry to remove, so the list only shrinks.
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { dirname, join, relative } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { reactCompilerSkips, type CompilerSkip } from '../react-compiler.ts';

const testsDir = dirname(fileURLToPath(import.meta.url));
const rendererDir = join(testsDir, '../src/renderer/src');
const baselinePath = join(testsDir, 'react-compiler-coverage.json');

function rendererSources(dir: string, files: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) rendererSources(path, files);
    else if (/\.tsx?$/.test(name) && !name.endsWith('.d.ts') && !name.includes('.gen.')) files.push(path);
  }
  return files;
}

/** Compiles every file, spread over worker threads: one at a time takes over a minute. */
async function compileAll(paths: string[]): Promise<Array<[string, CompilerSkip[]]>> {
  const count = Math.max(1, Math.min(8, availableParallelism() - 1, paths.length));
  const shares = Array.from({ length: count }, (_, index) => paths.filter((_, i) => i % count === index));
  const results = await Promise.all(shares.map((share) => new Promise<Array<[string, CompilerSkip[]]>>((resolve, reject) => {
    const worker = new Worker(new URL('./react-compiler-worker.mts', import.meta.url), { workerData: { paths: share } });
    worker.once('message', resolve);
    worker.once('error', reject);
    worker.once('exit', (code) => { if (code !== 0) reject(new Error(`compiler worker exited with ${code}`)); });
  })));
  return results.flat();
}

test('the coverage check names each skipped function and passes a clean one', async () => {
  const skipped = await reactCompilerSkips(`
    import { memo, useRef, useState } from 'react';
    export function Counter() { const seen = useRef(0); seen.current += 1; return <p>{seen.current}</p>; }
    export const Row = memo(function Row() { 'use no memo'; return <li />; });
    export const useOptedOut = () => { 'use no memo'; return useState(1); };
  `, 'counter.tsx');
  assert.deepEqual(skipped, [
    { name: 'Counter', line: 3, reason: 'Cannot access refs during render' },
    { name: 'Row', line: 4, reason: "opted out with a 'use no memo' directive" },
    { name: 'useOptedOut', line: 5, reason: "opted out with a 'use no memo' directive" },
  ]);
  assert.deepEqual(await reactCompilerSkips(`
    export function Greeting({ name }: { name: string }) { return <p>Hello {name}</p>; }
  `, 'greeting.tsx'), []);
});

/** `names` without one occurrence of each of `minus`. */
function without(names: readonly string[], minus: readonly string[]): string[] {
  const left = [...names];
  for (const name of minus) {
    const index = left.indexOf(name);
    if (index !== -1) left.splice(index, 1);
  }
  return left;
}

test('the React Compiler skips no renderer function beyond the baseline', { timeout: 600_000 }, async () => {
  const baseline: Record<string, string[]> = JSON.parse(readFileSync(baselinePath, 'utf8'));
  const found: Record<string, CompilerSkip[]> = {};
  for (const [path, skips] of await compileAll(rendererSources(rendererDir))) {
    if (skips.length > 0) found[relative(rendererDir, path)] = skips;
  }
  const problems: string[] = [];
  for (const file of new Set([...Object.keys(baseline), ...Object.keys(found)])) {
    const expected = baseline[file] ?? [];
    const skips = found[file] ?? [];
    const added = without(skips.map((skip) => skip.name), expected);
    const fixed = without(expected, skips.map((skip) => skip.name));
    for (const name of new Set(added)) {
      problems.push(`${file}: ${name} is skipped (not in the baseline)\n${skips
        .filter((skip) => skip.name === name)
        .map((skip) => `    line ${skip.line ?? '?'}: ${skip.reason}`).join('\n')}`);
    }
    if (fixed.length > 0) {
      problems.push(`${file}: ${fixed.join(', ')} now compile${fixed.length === 1 ? 's' : ''}; remove ${fixed.length === 1 ? 'it' : 'them'} from react-compiler-coverage.json`);
    }
  }
  assert.deepEqual(problems, []);
});
