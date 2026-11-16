import assert from 'node:assert/strict';
import test from 'node:test';

import { IPC } from '../src/shared/channels.ts';
import { resolveUpdaterSimulationEvent } from '../src/main/updater/simulator.ts';

test('updater simulator emits the production renderer events for every state', () => {
  assert.deepEqual(resolveUpdaterSimulationEvent({ status: 'idle' }), {
    channel: IPC.updaterReset,
    payload: {},
  });
  assert.deepEqual(resolveUpdaterSimulationEvent({ status: 'checking' }), {
    channel: IPC.updaterChecking,
    payload: { userInitiated: true },
  });
  assert.deepEqual(resolveUpdaterSimulationEvent({ status: 'available', version: '26.709.1' }), {
    channel: IPC.updaterAvailable,
    payload: { version: '26.709.1', staged: false, userInitiated: true },
  });
  assert.deepEqual(resolveUpdaterSimulationEvent({ status: 'downloading', percent: 42.6 }), {
    channel: IPC.updaterInstalling,
    payload: { version: '26.999.0-dev', percent: 43, userInitiated: true },
  });
  assert.deepEqual(resolveUpdaterSimulationEvent({ status: 'ready', version: '26.709.1' }), {
    channel: IPC.updaterInstalling,
    payload: { version: '26.709.1', percent: 100, userInitiated: true },
  });
  assert.deepEqual(resolveUpdaterSimulationEvent({ status: 'not_available' }), {
    channel: IPC.updaterNotAvailable,
    payload: { version: '26.999.0-dev', userInitiated: true },
  });
  assert.deepEqual(resolveUpdaterSimulationEvent({ status: 'error', error: 'feed failed' }), {
    channel: IPC.updaterError,
    payload: { message: 'feed failed', userInitiated: true },
  });
});

test('updater simulator validates requests and clamps progress', () => {
  assert.deepEqual(resolveUpdaterSimulationEvent({ status: 'downloading', percent: 999 }), {
    channel: IPC.updaterInstalling,
    payload: { version: '26.999.0-dev', percent: 100, userInitiated: true },
  });
  assert.throws(() => resolveUpdaterSimulationEvent({ status: 'unknown' }), /Invalid updater simulator status/);
  assert.throws(() => resolveUpdaterSimulationEvent(null), /Updater simulator request must be an object/);
});
