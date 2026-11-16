import assert from 'node:assert/strict';
import test from 'node:test';
import { MrWorkspaceAttachmentService } from '../src/main/services/git/attach-mr-workspace.ts';
import { RuntimeHostGitTransport } from '../src/main/services/git/runtime.ts';

test('explicit MR attachment uses its verified Runtime without focus changes or reconnects', async () => {
  let current = true;
  const saved: unknown[] = [];
  const local = { connected: true, runtimeUrl: 'http://local.test', generation: 1 };
  const remote = { id: 'remote', host: 'build.test', user: 'dev', port: 2022, identityFile: '/key', configAlias: 'builder', connected: true, runtimeUrl: 'http://remote.test', generation: 1 };
  const orchestrator = {
    assertExperimentalFeatureEnabled() {}, isRuntimeTrulyReady: () => true,
    getLocalRuntimeUrl: () => local.runtimeUrl, getLocalRuntimeConnection: () => local,
    captureWorkspaceAttachmentScope: (_kind: string, account: string) => { if (account !== 'alice') throw new Error('superseded'); return () => current; },
    attachLocalWorkspace: async (path: string, url: string, label: string, canPersist: () => boolean) => {
      if (!canPersist()) throw new Error('superseded'); saved.push({ path, url, label }); return { workspaceId: 'local-workspace' };
    },
  };
  let expireDuringRegistration = false;
  const ssh = {
    listHosts: () => [remote], connectHost: async () => { assert.fail('Attachment cannot reconnect'); },
    addWorkspace: async (config: unknown, options: { shouldPersist: () => boolean }) => {
      if (expireDuringRegistration) current = false;
      if (!options.shouldPersist()) throw new Error('superseded');
      saved.push(config); return { id: 'remote-workspace' };
    },
  };
  const runtime = new RuntimeHostGitTransport(orchestrator as any, ssh as any);
  const service = new MrWorkspaceAttachmentService(runtime, orchestrator as any, ssh as any);
  const request = { owner: { accountId: 'alice', runtimeUrl: local.runtimeUrl, generation: 1 }, workspaceRoot: '/checkout/repo', label: 'MR !1' };
  assert.deepEqual(await service.attach(request), { workspaceId: 'local-workspace', runtimeUrl: local.runtimeUrl });
  const remoteRequest = { ...request, hostId: 'remote', owner: { ...request.owner, runtimeUrl: remote.runtimeUrl } };
  assert.deepEqual(await service.attach(remoteRequest), { workspaceId: 'remote-workspace', runtimeUrl: remote.runtimeUrl });
  assert.deepEqual(saved, [{ path: '/checkout/repo', url: local.runtimeUrl, label: 'MR !1' }, {
    host: 'build.test', user: 'dev', port: 2022, identityFile: '/key', configAlias: 'builder', remoteRoot: '/checkout/repo', label: 'MR !1',
  }]);
  await assert.rejects(service.attach({ ...request, owner: { ...request.owner, accountId: 'bob' } }), /superseded/);
  await assert.rejects(service.attach({ ...request, owner: { ...request.owner, generation: 0 } }), /superseded/);
  remote.connected = false;
  await assert.rejects(service.attach(remoteRequest), /disconnected/);
  remote.connected = true;
  expireDuringRegistration = true;
  await assert.rejects(service.attach(remoteRequest), /superseded/);
  assert.equal(saved.length, 2, 'An expired operation never attaches a project to another session');
});
