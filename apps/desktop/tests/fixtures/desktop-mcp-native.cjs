// Run under Electron: the real DesktopMcpProcessHost imports Electron's app API.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { mkdirSync } = require('node:fs');
const { join, resolve } = require('node:path');
const { app } = require('electron');
require('tsx/cjs');

const root = process.env.CAIRNLY_DESKTOP_MCP_SMOKE_ROOT;
assert.ok(root, 'An isolated smoke root is required');
mkdirSync(join(root, 'profile'), { recursive: true });
app.setPath('userData', join(root, 'profile'));
app.setAppLogsPath(join(root, 'logs'));
const desktopRoot = resolve(__dirname, '../..');
let host;
let python;

async function main() {
  try {
    await app.whenReady();
    const { DesktopMcpProcessHost } = require('../../src/main/services/desktop-mcp/DesktopMcpProcessHost.ts');
    const { DesktopMcpToolRouter } = require('../../src/main/services/desktop-mcp/DesktopMcpToolRouter.ts');
    const listCalls = [];
    host = new DesktopMcpProcessHost(new DesktopMcpToolRouter({
      browsers: { listByChat(chatId) { listCalls.push(chatId); return []; } },
    }), { processEntry: join(desktopRoot, 'out/main/desktopMcpProcess.js') });
    const info = await host.ensureStarted();
    python = spawn(process.env.CAIRNLY_DESKTOP_MCP_SMOKE_PYTHON, [join(__dirname, 'desktop_mcp_consumer.py')], {
      env: {
        ...process.env,
        PYTHONPATH: [resolve(desktopRoot, '../runtime'), resolve(desktopRoot, '../../packages/cairnly-sdk')].join(require('node:path').delimiter),
        CAIRNLY_DATA_DIR: join(root, 'data'),
        CAIRNLY_RUNTIME_HOME: join(root, 'runtime'),
        CAIRNLY_DESKTOP_MCP_URL: info.url,
        CAIRNLY_DESKTOP_MCP_TOKEN: info.token,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    python.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
    python.stderr.setEncoding('utf8').on('data', chunk => { output += chunk; });
    const code = await new Promise((resolveExit, reject) => {
      python.once('error', reject);
      python.once('close', resolveExit);
    });
    assert.equal(code, 0, output);
    assert.deepEqual(listCalls, ['chat-smoke']);
    assert.match(output, /runtime desktop MCP consumed desktop_ping/);
    console.log(output.trim());
    console.log(`native Electron MCP smoke passed (Electron ${process.versions.electron})`);
    host.stop();
    app.exit(0);
  } catch (error) {
    console.error(error);
    python?.kill();
    host?.stop();
    app.exit(1);
  }
}

process.on('SIGTERM', () => {
  python?.kill();
  host?.stop();
  app.exit(1);
});
void main();
