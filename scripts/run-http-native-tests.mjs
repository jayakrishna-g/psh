// Opt-in native HTTP regressions; excluded from root make test and builds.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const desktop = fileURLToPath(new URL('../apps/desktop/', import.meta.url));
const nodeArgs = ['--import', 'tsx', '--test', '--test-reporter=spec',
  'tests/http-egress-native.test.mts', 'tests/runtime-artifact-native.test.mts'];
const needsDisplay = process.platform === 'linux' && !process.env.DISPLAY;
const command = needsDisplay ? 'xvfb-run' : process.execPath;
const args = needsDisplay ? ['-a', process.execPath, ...nodeArgs] : nodeArgs;
const child = spawn(command, args, {
  cwd: desktop, stdio: 'inherit',
  env: { ...process.env, CAIRNLY_RUN_HTTP_NATIVE_E2E: '1', CAIRNLY_RUN_STARTUP_E2E: '1' },
});
child.on('error', error => {
  console.error(needsDisplay && error.code === 'ENOENT'
    ? 'Native HTTP tests require xvfb-run (Xvfb and xauth) plus Electron Linux system libraries on headless CI.'
    : error);
  process.exitCode = 1;
});
child.on('exit', (code, signal) => { process.exitCode = code ?? (signal ? 1 : 0); });
