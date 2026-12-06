import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import { isolatedSmokeEnvironment } from './helpers/runtime-smoke.mjs';

test('smoke environment isolates real credentials, paths, and service routing', () => {
  const env = isolatedSmokeEnvironment({
    PATH: '/bin', DB_PATH: '/live/cairnly.db', AUTH_PATH: '/live/auth', LOCK_PATH: '/live/lock',
    CAIRNLY_RUNTIME_INSTANCE_DIR: '/live/instance', CAIRNLY_RUNTIME_TOKEN: 'live-token',
    PYAPP_INSTALL_DIR: '/live/python', RUNTIME_SUPABASE_URL: 'https://live.supabase.example',
    SUPABASE_URL: 'https://other-live.supabase.example', CAIRNLY_MESH_SECRET: 'live-mesh',
    RUNTIME_SUPABASE_ANON_KEY: 'live-anon-key', SUPABASE_ANON_KEY: 'other-live-anon-key',
  }, '/isolated', 'http://127.0.0.1:12345');
  assert.equal(env.PATH, '/bin');
  for (const key of ['DB_PATH', 'AUTH_PATH', 'LOCK_PATH', 'CAIRNLY_RUNTIME_INSTANCE_DIR',
    'CAIRNLY_RUNTIME_TOKEN', 'PYAPP_INSTALL_DIR']) assert.equal(env[key], undefined);
  assert.equal(env.CAIRNLY_DATA_DIR, join('/isolated', 'data'));
  assert.equal(env['PYAPP_INSTALL_DIR_CAIRNLY-LOCAL-RUNTIME'], join('/isolated', 'pyapp'));
  assert.equal(env.RUNTIME_SUPABASE_URL, 'http://127.0.0.1:12345');
  assert.equal(env.SUPABASE_URL, 'http://127.0.0.1:12345');
  assert.ok(env.RUNTIME_SUPABASE_ANON_KEY, 'the runtime refuses sign-in without an anon key');
  for (const key of ['RUNTIME_SUPABASE_ANON_KEY', 'SUPABASE_ANON_KEY']) {
    assert.ok(!['live-anon-key', 'other-live-anon-key'].includes(env[key]), key);
  }
  assert.notEqual(env.CAIRNLY_MESH_SECRET, 'live-mesh');
});
