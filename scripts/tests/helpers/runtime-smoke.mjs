/** Exercise Runtime HTTP/auth composition from the test stage or an explicit artifact test. */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const ACCESS_TOKEN = 'runtime-smoke-access-token';
const REFRESH_TOKEN = 'runtime-smoke-refresh-token';
const ANON_KEY = 'runtime-smoke-anon-key';
/** A Supabase Auth user, as `GET /auth/v1/user` returns it. */
const SUPABASE_USER = {
  id: '00000000-0000-4000-8000-00000000c0de',
  email: 'smoke@example.test',
  user_metadata: { full_name: 'Runtime Smoke', user_name: 'runtime-smoke' },
  app_metadata: { provider: 'github', roles: [] },
};

export function isolatedSmokeEnvironment(environment, root, upstream) {
  const env = Object.fromEntries(Object.entries(environment).filter(([key]) =>
    !/^(CAIRNLY_|RUNTIME_|PYAPP_)/.test(key)
    && !['DB_PATH', 'AUTH_PATH', 'LOCK_PATH', 'OSS_BUCKET'].includes(key)));
  Object.assign(env, {
    LOAD_INFRA_ENV: '0', DEV_MODE: 'false', ENVIRONMENT: 'production',
    CAIRNLY_DATA_DIR: join(root, 'data'), CAIRNLY_RUNTIME_HOME: join(root, 'runtime'),
    CAIRNLY_LOG_DIR: join(root, 'logs'), CAIRNLY_MESH_SECRET: 'isolated-smoke-mesh',
    CAIRNLY_RUNTIME_CLIENT_ID: 'desktop', CAIRNLY_RUNTIME_CLIENT_UID: 'artifact-smoke',
    'PYAPP_INSTALL_DIR_CAIRNLY-LOCAL-RUNTIME': join(root, 'pyapp'),
    SUPABASE_ANON_KEY: ANON_KEY, RUNTIME_SUPABASE_ANON_KEY: ANON_KEY,
  });
  for (const name of ['API_GATEWAY_URL', 'REGISTRY_URL', 'SUPABASE_URL',
    'WEB_CLIENT_BFF_URL', 'INTERNET_PROBE_URL']) {
    env[name] = upstream;
    env[`RUNTIME_${name}`] = upstream;
  }
  return env;
}

function s256(verifier) {
  return createHash('sha256').update(verifier).digest('base64url');
}

/** Fakes the Supabase Auth endpoints the runtime signs in with, and every other upstream. */
async function fixtureServer() {
  const challenges = new Map();
  let exchanges = 0;
  let logouts = 0;
  const server = createServer(async (request, response) => {
    try {
      let raw = '';
      for await (const chunk of request) {
        raw += chunk;
        if (raw.length > 16_384) throw new Error('fixture request too large');
      }
      const body = raw ? JSON.parse(raw) : {};
      const send = (status, payload) => {
        response.writeHead(status, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify(payload));
      };
      const url = new URL(request.url, 'http://fixture.invalid');
      const bearer = String(request.headers.authorization || '').replace(/^Bearer /, '');
      // Every server-side Supabase Auth call carries the project's anon key.
      if (url.pathname.startsWith('/auth/v1/') && url.pathname !== '/auth/v1/authorize'
        && request.headers.apikey !== ANON_KEY) {
        return send(401, { msg: 'Invalid API key' });
      }
      switch (url.pathname) {
        case '/auth/v1/health': return send(200, { name: 'GoTrue' });
        case '/auth/v1/authorize': {
          // The browser leg: Supabase signs the user in with the provider and
          // returns to redirect_to with an auth code bound to the challenge.
          const redirectTo = url.searchParams.get('redirect_to');
          if (url.searchParams.get('provider') !== 'github' || !redirectTo
            || url.searchParams.get('code_challenge_method') !== 's256') {
            return send(400, { msg: 'Invalid authorize request' });
          }
          const code = `smoke-code-${challenges.size}`;
          challenges.set(code, url.searchParams.get('code_challenge'));
          const target = new URL(redirectTo);
          target.searchParams.set('code', code);
          response.writeHead(302, { Location: target.href });
          return response.end();
        }
        case '/auth/v1/token': {
          const challenge = challenges.get(body.auth_code);
          if (url.searchParams.get('grant_type') !== 'pkce' || !challenge
            || typeof body.code_verifier !== 'string' || s256(body.code_verifier) !== challenge) {
            return send(400, { error_code: 'bad_code_verifier', msg: 'Invalid PKCE exchange' });
          }
          challenges.delete(body.auth_code);
          exchanges += 1;
          return send(200, {
            access_token: ACCESS_TOKEN,
            refresh_token: REFRESH_TOKEN,
            token_type: 'bearer',
            expires_in: 3600,
            expires_at: Math.floor(Date.now() / 1000) + 3600,
            user: SUPABASE_USER,
          });
        }
        case '/auth/v1/user':
          return bearer === ACCESS_TOKEN
            ? send(200, SUPABASE_USER)
            : send(401, { msg: 'invalid JWT' });
        case '/auth/v1/logout':
          if (bearer === ACCESS_TOKEN) logouts += 1;
          response.writeHead(204);
          return response.end();
        default:
          // A feature may reject a request independently of the Cairnly session.
          return send(401, { detail: 'Feature credential unavailable' });
      }
    } catch {
      response.writeHead(500);
      response.end('Fixture request failed');
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    server, exchanges: () => exchanges, logouts: () => logouts,
    url: `http://127.0.0.1:${server.address().port}`,
  };
}

export async function runRuntimeSmoke({ command, args = [], env = process.env, timeoutMs = 240_000, verifyClient }) {
  const root = await mkdtemp(join(tmpdir(), 'cairnly-artifact-smoke-'));
  const fixture = await fixtureServer().catch(async error => {
    await rm(root, { recursive: true, force: true });
    throw error;
  });
  const isolated = isolatedSmokeEnvironment(env, root, fixture.url);
  const cli = async (...commandArgs) => {
    let stdout;
    try {
      ({ stdout } = await execFileAsync(command, [...args, ...commandArgs], {
        cwd: root, env: isolated, timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
      }));
    } catch (error) {
      // CLI stdout includes the transport token. Never include it in CI logs.
      throw new Error(`Runtime smoke command ${commandArgs[0]} failed (${error.code ?? error.signal ?? 'spawn'}); diagnostics: ${root}`);
    }
    try { return JSON.parse(stdout); } catch {
      throw new Error(`Runtime smoke command ${commandArgs[0]} did not return JSON; diagnostics: ${root}`);
    }
  };
  let stopped = false;
  let succeeded = false;
  try {
    let ready = await cli('ensure', '--json', '--timeout', '120');
    assert.equal(ready.ready, true, 'launcher must return a ready runtime');
    assert.ok(ready.token, 'launcher must return a transport token');
    let base = `http://127.0.0.1:${ready.port}`;
    const request = (path, options = {}, authenticated = true) => fetch(base + path, {
      ...options,
      headers: { ...(authenticated ? { Authorization: `Bearer ${ready.token}` } : {}),
        'Content-Type': 'application/json', ...options.headers },
      signal: AbortSignal.timeout(15_000),
    });
    const json = async (path, options) => {
      const response = await request(path, options);
      assert.equal(response.status, 200, `${path} must succeed`);
      return response.json();
    };
    assert.equal((await request('/ready', {}, false)).status, 200);
    const { auth_url: loginUrl } = await json('/api/auth/login-url');
    assert.equal(loginUrl, base + '/api/auth/login');
    // A system browser has neither the transport bearer nor a Runtime cookie.
    const signInPage = await request('/api/auth/login', {}, false);
    assert.equal(signInPage.status, 200, 'browser login must not require the transport token');
    const start = await request('/api/auth/login/start?provider=github', { redirect: 'manual' }, false);
    assert.equal(start.status, 302, 'starting a GitHub sign-in must redirect to Supabase');
    const authorize = new URL(start.headers.get('location'));
    assert.equal(`${authorize.origin}${authorize.pathname}`, `${fixture.url}/auth/v1/authorize`);
    assert.ok(authorize.searchParams.get('code_challenge'), 'sign-in must use PKCE');
    const returned = await fetch(authorize, { redirect: 'manual', signal: AbortSignal.timeout(15_000) });
    assert.equal(returned.status, 302);
    const callbackUrl = new URL(returned.headers.get('location'));
    assert.equal(callbackUrl.origin, base, 'Supabase must return to this runtime');
    assert.equal(callbackUrl.pathname, '/api/auth/callback');
    const callback = await request(callbackUrl.pathname + callbackUrl.search, {}, false);
    assert.equal(callback.status, 200, 'cookie-less browser callback must complete');
    assert.equal(fixture.exchanges(), 1);
    assert.equal((await json('/api/auth/whoami?force=true')).id, SUPABASE_USER.id);
    assert.equal((await request('/api/auth/session-token', {}, false)).status, 401);
    assert.equal((await request('/api/workspaces', {}, false)).status, 401);
    assert.equal((await request('/api/store/mcp-servers')).status, 401);
    assert.equal((await json('/api/auth/whoami?force=true')).id, SUPABASE_USER.id,
      'a feature 401 must preserve a valid Cairnly session');

    const workspaceRoot = join(root, 'project');
    await mkdir(workspaceRoot);
    const workspace = await json('/api/workspaces', {
      method: 'POST', body: JSON.stringify({ workspace_root: workspaceRoot }),
    });
    const chatsPath = `/api/workspaces/${workspace.workspace_id}/chats`;
    const chat = await json(chatsPath, { method: 'POST', body: JSON.stringify({ title: 'Artifact smoke' }) });
    await verifyClient?.({ runtimeUrl: base, transportToken: ready.token,
      version: ready.version, variant: ready.variant, workspaceId: workspace.workspace_id, chatId: chat.chat_id, phase: 'login' });
    const previous = ready;
    ready = await cli('restart', '--json', '--timeout', '120');
    base = `http://127.0.0.1:${ready.port}`;
    assert.equal(ready.ready, true);
    assert.notEqual(ready.pid, previous.pid);
    assert.ok(ready.token !== previous.token, 'restart must rotate the transport token');
    assert.equal((await json('/api/auth/whoami?force=true')).id, SUPABASE_USER.id);
    assert.ok((await json(chatsPath)).some(row => row.chat_id === chat.chat_id));
    await verifyClient?.({ runtimeUrl: base, transportToken: ready.token,
      version: ready.version, variant: ready.variant, workspaceId: workspace.workspace_id, chatId: chat.chat_id, phase: 'restart' });
    assert.equal((await request('/api/workspaces', {
      headers: { Authorization: `Bearer ${previous.token}` },
    })).status, 401, 'restart must invalidate the old transport token');
    assert.equal((await request('/api/auth/logout', { method: 'POST', body: '{}' })).status, 200);
    assert.equal(fixture.logouts(), 1, 'logout must sign the session out of Supabase');
    assert.equal((await request('/api/auth/whoami?force=true')).status, 401, 'logout must end the session');
    await cli('stop', '--json');
    assert.equal((await cli('status', '--json')).running, false);
    stopped = true;
    succeeded = true;
    return { version: ready.version, checks: ['ready', 'browser-login', 'private-api-auth',
      'feature-401', 'session-and-chat-restart', 'transport-rotation', 'logout', 'stop'] };
  } catch (error) {
    error.message += `; diagnostics: ${root}`;
    throw error;
  } finally {
    try {
      if (!stopped) {
        await cli('stop', '--json');
        stopped = (await cli('status', '--json')).running === false;
      }
    } finally {
      fixture.server.closeAllConnections();
      await new Promise(resolve => fixture.server.close(resolve));
      // A failed stop retains diagnostics/storage until the daemon is handled.
      if (stopped && succeeded) await rm(root, { recursive: true, force: true });
    }
  }
}
