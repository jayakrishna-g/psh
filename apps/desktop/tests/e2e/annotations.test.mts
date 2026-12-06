import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const desktop = new URL('../../', import.meta.url);
const fixtures = new URL('./fixtures/', import.meta.url);
const electron = createRequire(new URL('package.json', desktop))(
  'electron',
) as string;

test(
  'rendered annotations preserve comments and reconcile highlights with the composer',
  {
    timeout: 60_000,
  },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'cairnly-annotations-e2e-'));
    let child: ReturnType<typeof spawn> | undefined;
    t.after(async () => {
      if (child?.pid && child.exitCode === null && child.signalCode === null) {
        const exited = once(child, 'exit');
        child.kill('SIGKILL');
        await exited;
      }
      await rm(root, { recursive: true, force: true });
    });
    const assets = new URL('out/renderer/assets/', desktop);
    const assetNames = await readdir(assets);
    const workerName = assetNames.find((name) =>
      /^worker-portable-.*\.js$/.test(name),
    );
    assert.ok(
      workerName,
      'build Desktop before running the rendered annotation test',
    );
    await build({
      entryPoints: [
        fileURLToPath(new URL('annotations-renderer.tsx', fixtures)),
      ],
      outfile: join(root, 'renderer.js'),
      bundle: true,
      platform: 'browser',
      format: 'iife',
      // Host-state modules subscribe during evaluation, before fixture data is
      // installed. These no-op subscriptions represent an idle, offline host.
      banner: {
        js: `window.electronAPI = {
          onHostMessage: (listener) => {
            window.annotationHostMessage = listener;
            return () => {};
          },
          onDesktopState: () => () => {},
          sendMessage: (message) => {
            if (message.type !== 'ready') throw new Error('Unexpected host request: ' + message.type);
          },
        };`,
      },
      tsconfig: fileURLToPath(new URL('tsconfig.json', desktop)),
      define: { 'process.env.NODE_ENV': '"test"', 'import.meta.env': '{}' },
      // KaTeX's stylesheet (imported by the rendered Markdown) pulls in .woff/.woff2 fonts.
      loader: { '.svg': 'dataurl', '.png': 'dataurl', '.ttf': 'file', '.woff': 'file', '.woff2': 'file' },
      plugins: [
        {
          name: 'production-monaco-workers',
          setup(builder) {
            builder.onResolve({ filter: /\.worker\.js\?worker$/ }, ({ path }) => ({
              path: path.split('/').at(-1)!.replace('.js?worker', ''),
              namespace: 'monaco-worker-url',
            }));
            builder.onLoad({ filter: /.*/, namespace: 'monaco-worker-url' }, ({ path }) => {
              const name = assetNames.find((asset) => asset.startsWith(`${path}-`) && asset.endsWith('.js'));
              assert.ok(name, `build Desktop to produce ${path}`);
              return {
                contents: `export default class extends Worker { constructor() { super(${JSON.stringify(new URL(name, assets).href)}, { type: 'module' }); } }`,
                loader: 'js',
              };
            });
          },
        },
        {
          name: 'production-diff-worker',
          setup(builder) {
            builder.onResolve({ filter: /worker-portable\.js\?url$/ }, () => ({
              path: 'worker',
              namespace: 'artifact-url',
            }));
            builder.onLoad({ filter: /.*/, namespace: 'artifact-url' }, () => ({
              contents: `export default ${JSON.stringify(new URL(workerName, assets).href)}`,
              loader: 'js',
            }));
          },
        },
      ],
      logLevel: 'warning',
    });
    // Exercise the shipped theme and component CSS, not a visual approximation.
    // The dedicated npm script builds these assets before running Electron.
    const index = await readFile(
      new URL('out/renderer/index.html', desktop),
      'utf8',
    );
    const styles = [...index.matchAll(/href="([^\"]+\.css)"/g)]
      .map(
        (match) =>
          `<link rel="stylesheet" href="${new URL(match[1]!, new URL('out/renderer/index.html', desktop))}">`,
      )
      .join('\n');
    assert.ok(
      styles,
      'build Desktop before running the rendered annotation test',
    );
    await writeFile(
      join(root, 'index.html'),
      `<!doctype html><html class="dark"><head><link rel="stylesheet" href="renderer.css">${styles}</head>
    <body><div id="root" style="max-width:800px;margin:100px auto"></div><script src="renderer.js"></script></body></html>`,
    );
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    child = spawn(
      electron,
      [fileURLToPath(new URL('annotations-electron.cjs', fixtures)), root],
      {
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let output = '';
    child.stdout!.on('data', (data) => {
      output += data;
    });
    child.stderr!.on('data', (data) => {
      output += data;
    });
    const deadline = setTimeout(() => child!.kill('SIGKILL'), 45_000);
    t.after(() => clearTimeout(deadline));
    const [code, signal] = await once(child, 'exit');
    assert.equal(code, 0, `${output}\nElectron exit signal: ${signal}`);
    assert.match(output, /"ok":true/);
  },
);
