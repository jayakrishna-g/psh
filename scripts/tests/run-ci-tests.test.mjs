import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';

const exec = promisify(execFile);
const stack = resolve(import.meta.dirname, '../..');
const ciRunner = join(stack, 'scripts/run-ci-tests.mjs');
const list = async (...args) => JSON.parse((await exec(process.execPath, [ciRunner, '--list', ...args])).stdout);

test('a full run installs every environment once and selects every suite', async () => {
  const { setup, suites } = await list();
  assert.deepEqual(setup.map(chain => chain.name).sort(), ['node', 'python:runtime']);
  for (const [name, suite] of Object.entries(suites)) {
    for (const need of suite.needs) assert.ok(setup.some(chain => chain.name.endsWith(need)), `${name} needs ${need}`);
  }
  const runtimeGroups = JSON.parse((await exec(process.execPath, [join(stack, 'scripts/run-runtime-tests.mjs'), '--list'])).stdout);
  for (const name of Object.keys(runtimeGroups)) assert.ok(suites[name], `runtime group ${name}`);
});

test('the typecheck suites run in their own CI task, not in a full run', async () => {
  const full = await list();
  assert.deepEqual(Object.keys(full.suites).filter(name => name.startsWith('typecheck:')), []);
  const { setup, suites } = await list('--setup', '--only=typecheck');
  assert.deepEqual(Object.keys(suites).sort(),
    ['typecheck:cli', 'typecheck:runtime-bindings', 'typecheck:runtime-file-length', 'typecheck:runtime-ruff',
      'typecheck:runtime-ty', 'typecheck:vscode-extension']);
  assert.deepEqual(setup.map(chain => chain.name).sort(), ['node', 'python:runtime']);
});

test('the CPU-engagement profile stays out of a full run and runs only when named', async () => {
  const full = await list();
  assert.equal(full.suites['cpu-engagement'], undefined);
  const { suites } = await list('--only=cpu-engagement');
  assert.deepEqual(Object.keys(suites), ['cpu-engagement']);
  assert.equal(suites['cpu-engagement'].timeoutMs, 45 * 60_000);
});

test('the CLI typecheck covers its test files, not just src', async () => {
  // Tests run through tsx, which strips types without checking them, so
  // `npm test` passes with type errors in the tests themselves. Only the
  // typecheck suite can catch those, and only if its project includes them.
  const { suites } = await list('--setup', '--only=typecheck');
  const cli = suites['typecheck:cli'];
  assert.ok(cli.args.includes('tsconfig.test.json'),
    'typecheck:cli must use cli/tsconfig.test.json, which includes tests/**');
});

test('every documented CI subset names suites that exist', async () => {
  const docs = ['docs/flows/desktop-runtime.md', 'docs/flows/desktop-runtime/ci-coverage.md'];
  const texts = await Promise.all(docs.map(doc => readFile(join(stack, doc), 'utf8')));
  const selections = texts.flatMap(text => [...text.matchAll(/test:ci(?: --setup)? --only=([^\s`]+)/g)].map(match => match[1]));
  assert.ok(selections.length >= 5, 'the docs name the CI subsets to run');
  for (const only of selections) {
    const { suites } = await list(`--only=${only}`);
    assert.ok(Object.keys(suites).length > 0, only);
  }
  await assert.rejects(exec(process.execPath, [ciRunner, '--list', '--only=typo']), error => /Unknown test suite: typo/.test(error.stderr));
});

test('full CI runs the PyApp source download regressions', async () => {
  const { suites } = await list();
  assert.ok(suites['runtime-pyapp-source']);
  assert.ok(suites['runtime-pyapp-source'].args.includes('scripts/tests/runtime-pyapp-source.test.mjs'));
  assert.deepEqual(suites['runtime-pyapp-source'].needs, ['node']);
});

test('Bots UI journeys provision the pinned Playwright browser only when selected', async () => {
  const subset = await list('--only=bots-ui', '--setup');
  const browser = subset.setup.find(chain => chain.name === 'node').steps.find(step => step.name === 'node:playwright-browser');
  assert.ok(browser, 'A clean CI worker needs the pinned Playwright browser');
  assert.equal(browser.command, process.execPath);
  assert.equal(browser.timeoutMs, 45 * 60_000, 'A slow Chromium transfer must fit before setup retries restart it');
  assert.deepEqual(browser.args, [join(stack, 'node_modules/playwright/cli.js'), 'install',
    ...(process.platform === 'linux' ? ['--with-deps'] : []), '--only-shell', 'chromium']);
  const unrelated = await list('--only=renderer-bundle', '--setup');
  assert.ok(!unrelated.setup.find(chain => chain.name === 'node').steps.some(step => step.name === 'node:playwright-browser'));
});

test('Playwright browser downloads use its own CDN unless a mirror is configured', async () => {
  const browserStep = async env => {
    const { stdout } = await exec(process.execPath, [ciRunner, '--list', '--only=bots-ui', '--setup'], { env: { ...process.env, ...env } });
    return JSON.parse(stdout).setup.find(chain => chain.name === 'node')
      .steps.find(step => step.name === 'node:playwright-browser');
  };
  const cleared = await browserStep({ PLAYWRIGHT_DOWNLOAD_HOST: '' });
  assert.equal(cleared.env, undefined);
  const overridden = await browserStep({ PLAYWRIGHT_DOWNLOAD_HOST: 'https://mirror.example/playwright' });
  assert.equal(overridden.env.PLAYWRIGHT_DOWNLOAD_HOST, 'https://mirror.example/playwright');
});

test('Python wheels install at the lock\'s exact versions', async () => {
  // `uv sync --frozen` downloads from the absolute URLs in uv.lock. Projects
  // whose lock is pinned to the mirror sync; a lock still pinned to public
  // PyPI installs its exact versions and hashes through the mirror instead.
  const { setup } = await list();
  for (const chain of setup.filter(chain => chain.name.startsWith('python:'))) {
    const lock = await readFile(join(chain.steps[0].cwd, 'uv.lock'), 'utf8');
    if (lock.includes('https://files.pythonhosted.org/')) {
      const install = chain.steps.find(step => step.args[0] === 'pip');
      assert.ok(install, chain.name);
      assert.equal(install.args[install.args.indexOf('--index-url') + 1], process.env.PSH_CI_PYPI_MIRROR ?? 'https://pypi.org/simple/');
      assert.ok(chain.steps.some(step => step.args[0] === 'export' && step.args.includes('--frozen')), chain.name);
    } else {
      assert.deepEqual(chain.steps.map(step => step.args.slice(0, 3)), [['sync', '--frozen', '--inexact']], chain.name);
    }
  }
});

test('a standalone Bots UI selection provisions its Chromium', async () => {
  const { setup, suites } = await list('--only=bots-ui', '--setup');
  assert.deepEqual(Object.keys(suites), ['bots-ui']);
  const browser = setup.find(chain => chain.name === 'node').steps
    .find(step => step.args.includes('--only-shell') && step.args.includes('chromium'));
  assert.ok(browser, 'Bots journeys must launch on a clean worker');
});

test('packaged Runtime constraints match the Runtime lock', async () => {
  const lock = await readFile(join(stack, 'apps/runtime/uv.lock'), 'utf8');
  const versions = new Set([...lock.matchAll(/\[\[package\]\]\r?\nname = "([^"]+)"\r?\nversion = "([^"]+)"/g)]
    .map(match => `${match[1]}==${match[2]}`));
  assert.ok(versions.size > 100, 'read the complete Runtime dependency lock');
  const stale = [];
  for (const name of ['minimal', 'lazy-document-tools', '']) {
    const file = `runtime-constraints${name ? `-${name}` : ''}.txt`;
    const source = await readFile(join(stack, 'packages/runtime-bindings/scripts/runtime-bootstrap', file), 'utf8');
    for (const [pin] of source.matchAll(/^[A-Za-z0-9_.-]+==[^\s;]+/gm)) {
      if (!versions.has(pin)) stale.push(`${file}: ${pin}`);
    }
  }
  assert.deepEqual(stale, [], 'regenerate packaged constraints after changing runtime/uv.lock');
});

test('subsets set up only what they need and full setup stays opt-in', async () => {
  assert.deepEqual((await list('--only=http:python')).setup.map(chain => chain.name), ['python:runtime']);
  assert.deepEqual((await list('--only=http:python', '--setup')).setup.map(chain => chain.name), ['python:runtime', 'node']);
  assert.deepEqual((await list('--skip-setup')).setup, []);
});

test('the desktop SDK copy runs in the Runtime environment, without hosted services', async () => {
  const { setup, suites } = await list('--only=sdk,proxy-runtime-errors');
  assert.deepEqual(setup.map(chain => chain.name), ['python:runtime']);
  assert.equal(resolve(suites.sdk.cwd), join(stack, 'packages/sdk'));
  assert.deepEqual(suites['proxy-runtime-errors:runtime'].needs, ['runtime']);
  assert.ok(!Object.keys(suites).some(name => /web-client|llm-proxy|marketplace/.test(name)));
});

test('the shell gate stretches its waits on parallel runs like the Runtime groups', async () => {
  const env = { ...process.env };
  delete env.PSH_TEST_TIMEOUT_SCALE;
  const shell = async (...args) => JSON.parse((await exec(process.execPath, [ciRunner, '--list', '--only=runtime-shell', ...args],
    { env })).stdout).suites['runtime-shell'].env.PSH_TEST_TIMEOUT_SCALE;
  assert.equal(await shell('--workers=2'), '3');
  assert.equal(await shell('--workers=1', '--jobs=1'), undefined);
});

test('former make targets get the longest guard and Runtime groups keep theirs', async () => {
  const { suites } = await list();
  const runtimeGroups = JSON.parse((await exec(process.execPath, [join(stack, 'scripts/run-runtime-tests.mjs'), '--list'])).stdout);
  for (const [name, suite] of Object.entries(suites)) {
    if (runtimeGroups[name]) assert.equal(suite.timeoutMs, runtimeGroups[name].timeoutMs, name);
    // New, and shaped like the API group: its 10 minutes, stretched by the scale.
    else if (name === 'runtime-rest') assert.equal(suite.timeoutMs, 10 * 60_000, name);
    else assert.equal(suite.timeoutMs, 30 * 60_000, `${name} ran from make with no limit on master`);
  }
});

// A suite runs a file when it names the file or a directory above it;
// runtime-shell's wrapper names its own files.
const runsIn = suites => {
  const named = suites.flatMap(suite => suite.args.map(arg => resolve(suite.cwd, arg)));
  return path => named.some(owner => path === owner || path.startsWith(owner + sep));
};
const shellWrapper = () => readFile(join(stack, 'scripts/test-runtime-shell.py'), 'utf8');
const inShellWrapper = (wrapper, path) => wrapper.includes(`"${relative(join(stack, 'apps', 'runtime'), path).replaceAll('\\', '/')}"`);

test('every desktop unit test, Runtime test and release-tooling test file runs in some suite', async () => {
  const { suites } = await list();
  // The cpu-engagement profile is deliberately absent from a full run, but its
  // file still belongs to a suite: include suites that only a named selection
  // collects, so moving a suite out of `pnpm test:ci` never leaves a file orphaned.
  const named = await list('--only=cpu-engagement');
  const runs = runsIn([...Object.values(suites), ...Object.values(named.suites)]);
  const wrapper = await shellWrapper();
  const desktopTests = (await readdir(join(stack, 'apps/desktop/tests'))).filter(name => /\.test\.(?:cjs|mts)$/.test(name));
  const runtimeTests = (await readdir(join(stack, 'apps/runtime/tests'), { recursive: true }))
    .filter(path => /(^|[\\/])test_[^\\/]+\.py$/.test(path));
  assert.ok(desktopTests.length > 300 && runtimeTests.length > 300, 'the test trees were found');
  for (const name of desktopTests) assert.ok(runs(join(stack, 'apps/desktop/tests', name)), `desktop/tests/${name}`);
  for (const path of runtimeTests) {
    const file = join(stack, 'apps/runtime/tests', path);
    assert.ok(runs(file) || inShellWrapper(wrapper, file), `runtime/tests/${path}`);
  }
  const scriptsTests = (await readdir(join(stack, 'scripts/tests'))).filter(name => /\.test\.mjs$/.test(name));
  assert.ok(scriptsTests.includes('release.test.mjs'), 'the scripts test tree was found');
  for (const name of scriptsTests) assert.ok(runs(join(stack, 'scripts/tests', name)), `scripts/tests/${name}`);
});

test('the catch-alls take only what no other suite runs, the way npm test runs it', async () => {
  const { suites } = await list();
  const catchAlls = ['desktop-unit:cjs', 'desktop-unit:mts', 'runtime-rest', 'scripts-rest'];
  const runsElsewhere = runsIn(Object.entries(suites).filter(([name]) => !catchAlls.includes(name)).map(([, suite]) => suite));
  const wrapper = await shellWrapper();
  for (const name of catchAlls) {
    const files = suites[name].args.filter(arg => /\.(?:test\.(?:cjs|mts|mjs)|py)$/.test(arg));
    assert.ok(files.length > 0, name);
    for (const file of files) {
      const path = resolve(suites[name].cwd, file);
      assert.ok(!runsElsewhere(path) && !inShellWrapper(wrapper, path), `${name} repeats ${file}`);
    }
  }
  assert.ok(!suites['desktop-unit:cjs'].args.includes('--import'), '.cjs tests run without tsx');
  assert.ok(suites['desktop-unit:mts'].args.includes('tsx'), '.mts tests run through tsx');
  assert.ok(!suites['desktop-unit:mts'].args.some(arg => arg.startsWith('tests/e2e/')), 'e2e needs a built app');
});

test('Runtime request recovery includes the reasoning-history regressions', async () => {
  const recovery = (await list('--only=runtime-request-recovery:python')).suites['runtime-request-recovery:python'];
  assert.ok(recovery.args.includes('tests/llm/test_reasoning_history.py'));
  assert.ok(recovery.args.includes('tests/integration/test_reasoning_turn_e2e.py'));
});
