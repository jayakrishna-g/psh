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
const electron = createRequire(new URL('package.json', desktop))('electron') as string;

test('rendered Manager coordinates chats and exposes only management controls', { timeout: 60_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'cairnly-manager-e2e-'));
  const processState: { child?: ReturnType<typeof spawn> } = {};
  t.after(async () => {
    const child = processState.child;
    if (child?.pid && child.exitCode === null && child.signalCode === null) { const done = once(child, 'exit'); child.kill('SIGKILL'); await done; }
    await rm(root, { recursive: true, force: true });
  });
  const assets = new URL('out/renderer/assets/', desktop);
  const assetNames = await readdir(assets);
  await build({
    entryPoints: [fileURLToPath(new URL('manager-renderer.tsx', fixtures))], outfile: join(root, 'renderer.js'),
    // Match the production renderer's ESM dependency entry points, including
    // the lazy Lottie player used by the shared working status.
    mainFields: ['module', 'browser', 'main'],
    bundle: true, platform: 'browser', format: 'esm', tsconfig: fileURLToPath(new URL('tsconfig.json', desktop)),
    define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env': '{}' },
    banner: { js: `window.electronAPI = {
      onHostMessage: listener => { window.managerHostMessage = listener; return () => {}; },
      onDesktopState: listener => { window.managerDesktopState = listener; return () => {}; },
      sendMessage: () => {},
    };` },
    loader: { '.svg': 'dataurl', '.png': 'dataurl', '.ttf': 'file', '.woff': 'file', '.woff2': 'file' },
    plugins: [{ name: 'production-workers', setup(builder) {
      builder.onResolve({ filter: /\.worker\.js\?worker$|worker-portable\.js\?url$/ }, ({ path }) => ({ path: path.split('/').at(-1)!, namespace: 'built-worker' }));
      builder.onLoad({ filter: /.*/, namespace: 'built-worker' }, ({ path }) => {
        const prefix = path.replace('.js?worker', '').replace('.js?url', '');
        const asset = assetNames.find(name => name.startsWith(`${prefix}-`) && name.endsWith('.js'));
        assert.ok(asset, `Build Desktop to produce ${prefix}`);
        const url = JSON.stringify(new URL(asset, assets).href);
        return { contents: path.endsWith('?url') ? `export default ${url}` : `export default class extends Worker { constructor(){super(${url}, {type:'module'})} }`, loader: 'js' };
      });
    } }], logLevel: 'warning',
  });
  const index = await readFile(new URL('out/renderer/index.html', desktop), 'utf8');
  const styles = [...index.matchAll(/href="([^"]+\.css)"/g)].map(match => `<link rel="stylesheet" href="${new URL(match[1]!, new URL('out/renderer/index.html', desktop))}">`).join('\n');
  await writeFile(join(root, 'index.html'), `<!doctype html><html><head>${styles}</head><body><div id="root" style="height:100vh"></div><script type="module" src="renderer.js"></script></body></html>`);
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(electron, [fileURLToPath(new URL('manager-electron.cjs', fixtures)), root], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  processState.child = child;
  let output = '';
  child.stdout!.on('data', data => { output += data; });
  child.stderr!.on('data', data => { output += data; });
  const deadline = setTimeout(() => child!.kill('SIGKILL'), 45_000);
  t.after(() => clearTimeout(deadline));
  const [code, signal] = await once(child, 'exit');
  assert.equal(code, 0, `${output}\nElectron signal: ${signal}`);
  assert.match(output, /"ok":true/);
});
