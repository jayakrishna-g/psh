import assert from 'node:assert/strict';
import test from 'node:test';
import { configureRuntimeFetch, httpFetch, httpResponse } from '../../src/core/http.js';
import { runtimeJson } from '../../src/runtime-api/api.js';
import { configureRuntimeAuthToken } from '../../src/core/runtime-auth.js';
import { fetchRuntimeHealth } from '../../src/runtime-api/runtime.js';

test('existing Ky clients, runtime APIs and health helpers follow the host transport', async (t) => {
  const origin = 'http://127.0.0.1:51399';
  const requests: Request[] = [];
  const captured = httpResponse.extend({});
  configureRuntimeAuthToken('transport-fixture', origin);
  configureRuntimeFetch(async (input, init) => {
    requests.push(new Request(input, init));
    return new Response(JSON.stringify({ ok: true }), { headers: { 'Content-Type': 'application/json' } });
  });
  t.after(() => { configureRuntimeFetch(undefined); configureRuntimeAuthToken(null, origin); });
  await captured('https://artifact.example/manifest');
  await httpFetch('https://artifact.example/binary');
  await runtimeJson(origin, '/api/example');
  await fetchRuntimeHealth(origin);
  assert.equal(requests.length, 4);
  assert.equal(requests[2].headers.get('Authorization'), 'Bearer transport-fixture');
  assert.equal(requests[0].headers.get('Authorization'), null);
  assert.equal(requests[3].url, `${origin}/health`);
});
