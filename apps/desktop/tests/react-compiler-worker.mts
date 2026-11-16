// Compiles a share of the renderer for react-compiler-coverage.test.mts.
import { readFileSync } from 'node:fs';
import { parentPort, workerData } from 'node:worker_threads';
import { reactCompilerSkips } from '../react-compiler.ts';

const results: Array<[string, Awaited<ReturnType<typeof reactCompilerSkips>>]> = [];
for (const path of workerData.paths as string[]) {
  results.push([path, await reactCompilerSkips(readFileSync(path, 'utf8'), path)]);
}
parentPort!.postMessage(results);
