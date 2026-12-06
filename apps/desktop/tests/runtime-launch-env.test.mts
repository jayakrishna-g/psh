import assert from 'node:assert/strict';
import test from 'node:test';
import { createLocalRuntimeCliAdapter } from '../../../packages/runtime-bindings/src/node-runtime/runtime-cli.ts';
import { runtimeLaunchEnv } from '../src/main/runtime/runtime-paths.ts';

for (const mode of ['source', 'packaged'] as const) {
  test(`${mode} launch preserves required environment and refreshes inherited MCP metadata`, async () => {
    const inherited = {
      CAIRNLY_DESKTOP_MCP_URL: 'http://127.0.0.1:1111/mcp',
      CAIRNLY_DESKTOP_MCP_TOKEN: 'inherited-fixture-token',
      HTTPS_PROXY: 'http://proxy.example:8080',
      SSL_CERT_FILE: '/fixture/ca.pem',
    };
    const previous = Object.fromEntries(Object.keys(inherited).map(key => [key, process.env[key]]));
    const seen: NodeJS.ProcessEnv[] = [];
    try {
      Object.assign(process.env, inherited);
      const overrides = {
        ...runtimeLaunchEnv({ PATH: process.env.PATH }),
        CAIRNLY_RUNTIME_INSTANCE_ID: 'fixture-instance',
        'PYAPP_INSTALL_DIR_CAIRNLY-LOCAL-RUNTIME': '/fixture/pyapp',
        UV_CACHE_DIR: '/fixture/cache',
      };
      const adapter = createLocalRuntimeCliAdapter({
        ...(mode === 'source' ? { devSourceRun: true } : { runtimeBinary: '/fixture/runtime' }),
        runtimeBinaryEnv: overrides,
      }, { runSync: (_command, _args, options) => {
        seen.push(options.env);
        return { status: 0, stderr: '', stdout: JSON.stringify({
          ok: true, running: true, healthy: true, ready: true,
          pid: 42, port: 6123, token: 'fixture', version: '1.2.3',
          variant: 'prod', storage_owner_id: 'fixture',
        }) };
      } });
      process.env.CAIRNLY_DESKTOP_MCP_URL = 'http://127.0.0.1:2222/mcp';
      process.env.CAIRNLY_DESKTOP_MCP_TOKEN = 'current-fixture-token';
      await adapter.ensureReady();
      assert.ok(seen.length > 0);
      const env = seen.at(-1)!;
      assert.equal(env.CAIRNLY_DESKTOP_MCP_URL, process.env.CAIRNLY_DESKTOP_MCP_URL);
      assert.equal(env.CAIRNLY_DESKTOP_MCP_TOKEN, process.env.CAIRNLY_DESKTOP_MCP_TOKEN);
      assert.equal(env.HTTPS_PROXY, inherited.HTTPS_PROXY);
      assert.equal(env.SSL_CERT_FILE, inherited.SSL_CERT_FILE);
      assert.equal(env.HOME, process.env.HOME);
      for (const [key, value] of Object.entries(overrides)) assert.equal(env[key], value, key);
      delete process.env.CAIRNLY_DESKTOP_MCP_URL;
      delete process.env.CAIRNLY_DESKTOP_MCP_TOKEN;
      await adapter.status();
      assert.equal(seen.at(-1)!.CAIRNLY_DESKTOP_MCP_URL, undefined);
      assert.equal(seen.at(-1)!.CAIRNLY_DESKTOP_MCP_TOKEN, undefined);
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
}
