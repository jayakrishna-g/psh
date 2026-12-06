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

test('Coordinator lifecycle with the internal workspace excluded from project inventory', { timeout: 120_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'cairnly-coordinator-lifecycle-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const assets = new URL('out/renderer/assets/', desktop);
  const assetNames = await readdir(assets);
  await build({
    entryPoints: [fileURLToPath(new URL('coordinator-lifecycle-renderer.tsx', fixtures))], outfile: join(root, 'renderer.js'),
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
  for (const scenario of ['models', 'archive', 'activity', 'stale-archive']) {
    await t.test(scenario, { timeout: 25_000 }, async t => {
      const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
      const child = spawn(electron, [fileURLToPath(new URL('coordinator-lifecycle-electron.cjs', fixtures)), root, scenario], { env, stdio: ['ignore', 'pipe', 'pipe'] });
      t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
      let output = '';
      child.stdout!.on('data', data => { output += data; });
      child.stderr!.on('data', data => { output += data; });
      const [code, signal] = await once(child, 'exit');
      assert.equal(code, 0, `${output}\nElectron signal: ${signal}`);
    });
  }
});
