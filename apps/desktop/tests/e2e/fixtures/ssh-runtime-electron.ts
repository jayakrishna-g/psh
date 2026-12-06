/** Real Electron main-process SSH workflow with isolated persistence/auth fixtures. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { app } from 'electron';
import Store from 'electron-store';
import { runtimeAuthHeaders } from 'cairnly-runtime-bindings/node';
import { ChatSocket } from 'cairnly-runtime-bindings/socket';
import { SSHService } from '../../../src/main/ssh/service';
import { SSHTunnelManager } from '../../../src/main/ssh/tunnel-manager';
import { buildRemoteHostId } from '../../../src/main/ssh/host-connection';
import { sshCommands, sshSessions } from '../../../src/main/ssh/sessions';
import { buildRemoteWorkspaceKey, type DesktopStoreSchema, type StoredRemoteWorkspace } from '../../../src/main/config/store';
import { WorkspaceManager } from '../../../src/main/workspaces/workspace-manager';

const localRoot = process.env.SSH_E2E_LOCAL_ROOT!;
const remote = JSON.parse(readFileSync(join(localRoot, 'remote.json'), 'utf8'));
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
app.setPath('userData', join(localRoot, 'electron'));
app.setName('Cairnly SSH Test');
app.disableHardwareAcceleration();

async function run() {
  await app.whenReady();
  const [user, host] = remote.target.split('@');
  const initial: StoredRemoteWorkspace = {
    id: 'ssh_123456abcdef', kind: 'ssh', label: 'SSH integration fixture',
    host, user, port: remote.port, remoteRoot: remote.root + '/project', workspaceRoot: remote.root + '/project',
    identityFile: remote.identity, workspaceKey: '', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  };
  initial.workspaceKey = buildRemoteWorkspaceKey(initial);
  const store = new Store<DesktopStoreSchema>({ cwd: localRoot, name: 'desktop-store', defaults: {
    windowBounds: undefined, recentFolders: [], currentFolder: null, lastActiveWorkspaceId: null,
    authenticatedUserId: 'control-user', clientProfileId: 'ssh-e2e-profile', onboarding: null,
    onboardingCompletedVersion: null, onboardingInstallFingerprint: null, onboardingInstallReplacementExpectedAt: null,
    pendingAppLifecycleNotification: null, chatIds: {}, workspaces: [initial], remoteWorkspaces: [],
    publicSecretsCache: null,
  }});
  const manager = new WorkspaceManager(store);
  // Keep production monitoring and its two-failure threshold; shorten only
  // the polling interval so fault recovery does not add 30 seconds per run.
  const tunnels = new SSHTunnelManager({ healthCheckIntervalMs: 250 });
  let session = 'synthetic-session-desktop';
  const service = new SSHService(store, tunnels, manager, {
    getSessionToken: async () => session,
    retryBaseDelayMs: 5, quietRetryDelayMs: () => 60_000,
    connectionLogDirectory: join(localRoot, 'ssh-logs'),
  });
  const states: any[] = [];
  const progress: string[] = [];
  service.on('host-state-changed', (state) => states.push(state));
  service.on('bootstrap-progress', (event) => progress.push(event.phase));
  const hostId = buildRemoteHostId(initial);
  let socket: ChatSocket | undefined;
  async function api(url: string, path: string, method = 'GET', body?: unknown, expectedStatus = 200) {
    const response = await fetch(url + path, {
      method, headers: { ...runtimeAuthHeaders(url), 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10_000),
    });
    assert.equal(response.status, expectedStatus, `${path}: ${await response.clone().text()}`);
    if (expectedStatus === 204) return undefined;
    return response.json();
  }
  try {
    const connected = await service.connectHost(hostId);
    assert.equal(connected.environment.platform, 'linux');
    assert.equal((await api(connected.runtimeUrl, '/api/auth/whoami?force=true')).id, 'control-user');
    assert.ok(progress.includes('checking') && progress.includes('authenticating') && progress.includes('ready'));
    assert.equal(store.get('workspaces')[0].id, initial.id, 'connecting a machine must not implicitly register a folder');
    assert.deepEqual(connected.workspaceIds, []);
    const activated = await service.activateConnectedWorkspace(initial.id);
    assert.ok(activated, 'explicit project activation must register the connected folder');
    const saved = store.get('workspaces')[0] as StoredRemoteWorkspace;
    assert.match(saved.id, /^ws_[a-f0-9]{12}$/);
    assert.equal(activated.config.id, saved.id);
    assert.ok(activated.workspaceIds.includes(saved.id));
    const health = await api(connected.runtimeUrl, '/health');
    const chatsPath = `/api/workspaces/${saved.id}/chats`;
    const chat = await api(connected.runtimeUrl, chatsPath, 'POST', { title: 'Desktop SSH survives reconnect' });
    let socketConnections = 0;
    let socketDisconnections = 0;
    socket = new ChatSocket({ url: connected.runtimeUrl,
      auth: { token: connected.runtimeTransportToken },
      onConnect: () => socketConnections++, onDisconnect: () => socketDisconnections++,
    });
    await socket.waitUntilConnected(10_000);
    assert.equal((await socket.joinChat(chat.chat_id)).status, 'joined');
    assert.equal((await service.checkHostHealth(hostId)).healthy, true);
    console.log('PASS Desktop connect: real bootstrap, auth stdin, identity validation, tunnel and workspace persistence');

    const seeded = await sshCommands.run({ host, user, identityFile: remote.identity, sshPort: remote.port },
      [remote.python, remote.root + '/remote_fixture.py', 'seed-project'].map(quote).join(' '));
    assert.equal(seeded.ok, true, seeded.stderr);
    const filesystem = `/api/workspaces/${saved.id}/filesystem`;
    for (const parentPath of ['', 'repeat', 'repeat/repeat']) {
      await api(connected.runtimeUrl, filesystem + '/directories', 'POST', { parentPath, name: 'repeat' }, 201);
    }
    const nested = await api(connected.runtimeUrl, filesystem + '/children?path=repeat%2Frepeat');
    assert.ok(nested.entries.some((entry: any) => entry.path === 'repeat/repeat/repeat'));
    const preview = await api(connected.runtimeUrl, filesystem + '/preview?path=fixture.txt');
    const binary = randomBytes(1024 * 1024);
    const savedFile = await fetch(connected.runtimeUrl + filesystem + '/content?path=fixture.txt', {
      method: 'PUT', headers: { ...runtimeAuthHeaders(connected.runtimeUrl), 'X-Cairnly-File-Revision': preview.revision },
      body: binary, signal: AbortSignal.timeout(15_000),
    });
    assert.equal(savedFile.status, 200);
    assert.equal((await savedFile.json()).status, 'saved');
    const downloaded = await fetch(connected.runtimeUrl + filesystem + '/content?path=fixture.txt', {
      headers: runtimeAuthHeaders(connected.runtimeUrl), signal: AbortSignal.timeout(15_000),
    });
    assert.equal(downloaded.status, 200);
    assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), binary);
    await api(connected.runtimeUrl, `/api/workspaces/${saved.id}/git/stage`, 'POST', { files: ['fixture.txt'] }, 204);
    const git = await api(connected.runtimeUrl, `/api/workspaces/${saved.id}/git/status`);
    assert.equal(git.is_repo, true);
    assert.ok(git.files.some((file: any) => file.path === 'fixture.txt' && file.staged));
    console.log('PASS Desktop remote files/Git: repeated nested names, binary save/read and staging through runtime APIs');

    // An explicit disconnect retires the renderer endpoint. Like StreamManager,
    // replace the client when reconnecting to a new endpoint; only transient
    // transport recovery is expected to preserve a live client's URL.
    socket.close();
    socket = undefined;
    await service.disconnectHost(hostId);
    const second = await service.connectHost(hostId);
    assert.equal((await api(second.runtimeUrl, '/health')).pid, health.pid);
    assert.equal(second.runtimeTransportToken, connected.runtimeTransportToken);
    assert.equal((await api(second.runtimeUrl, chatsPath))[0].chat_id, chat.chat_id);
    socket = new ChatSocket({ url: second.runtimeUrl,
      auth: { token: second.runtimeTransportToken },
      onConnect: () => socketConnections++, onDisconnect: () => socketDisconnections++,
    });
    await socket.waitUntilConnected(10_000);
    assert.equal((await socket.joinChat(chat.chat_id)).status, 'joined');
    console.log('PASS Desktop disconnect/reconnect: same daemon, credential and chat');

    // Close the retained transport without marking the host undesired. The
    // service must recover without changing the daemon or relay URL.
    const beforeDrop = states.length;
    const connectionsBeforeDrop = socketConnections;
    const disconnectionsBeforeDrop = socketDisconnections;
    sshSessions.close({ host, user, identityFile: remote.identity, sshPort: remote.port });
    const deadline = Date.now() + 40_000;
    while (!states.slice(beforeDrop).some(state => state.status === 'connected')) {
      assert.ok(Date.now() < deadline, 'Desktop did not recover the dropped SSH transport');
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.ok(states.slice(beforeDrop).some(state => state.status !== 'connected'));
    const recoveredTransport = await service.connectHost(hostId);
    assert.equal(recoveredTransport.runtimeUrl, second.runtimeUrl);
    assert.equal(recoveredTransport.generation, second.generation);
    assert.equal(recoveredTransport.runtimeTransportToken, second.runtimeTransportToken);
    assert.equal((await api(recoveredTransport.runtimeUrl, '/health')).pid, health.pid);
    assert.equal((await api(recoveredTransport.runtimeUrl, chatsPath))[0].chat_id, chat.chat_id);
    await socket.waitUntilConnected(15_000);
    assert.ok(socketConnections > connectionsBeforeDrop && socketDisconnections > disconnectionsBeforeDrop);
    assert.equal((await socket.joinChat(chat.chat_id)).status, 'joined');
    console.log('PASS Desktop chat WebSocket: authenticates, joins and reconnects through the same recovered relay');
    console.log('PASS Desktop transport loss: automatic recovery preserves relay, generation, daemon and chat');

    socket.close();
    socket = undefined;

    const promotedUrl = await service.promoteRemoteRuntime(saved.id);
    assert.notEqual((await api(promotedUrl, '/health')).pid, health.pid);
    assert.equal((await api(promotedUrl, chatsPath))[0].chat_id, chat.chat_id);
    await service.killRemoteRuntime(saved.id);
    const restarted = await service.connectHost(hostId);
    assert.equal((await api(restarted.runtimeUrl, chatsPath))[0].chat_id, chat.chat_id);
    console.log('PASS Desktop promote/kill/reconnect: replacement and preserved chat');

    // A different authenticated identity must never be published as connected.
    await service.disconnectHost(hostId);
    session = 'synthetic-other-user';
    await assert.rejects(service.connectHost(hostId), (error: any) => {
      assert.equal(error.name, 'RemoteHostConnectionError');
      assert.equal(error.failure?.code, 'runtime_user_mismatch');
      assert.equal(error.failure?.phase, 'auth');
      return true;
    });
    assert.notEqual(states.at(-1)?.status, 'connected');
    assert.ok(!JSON.stringify(store.store).includes(session));
    session = 'synthetic-session-desktop-refreshed';
    const recovered = await service.connectHost(hostId);
    assert.equal((await api(recovered.runtimeUrl, '/api/auth/whoami?force=true')).id, 'control-user');
    console.log('PASS Desktop auth mismatch: refuses endpoint, then recovers with correct session');
    await service.killRemoteRuntime(saved.id);
    console.log(JSON.stringify({ ok: true, checks: 7 }));
  } finally {
    socket?.close();
    await service.shutdownConnections();
    await tunnels.disconnectAll();
  }
}
run().then(() => app.exit(0), (error) => { console.error(error.stack || String(error)); app.exit(1); });
