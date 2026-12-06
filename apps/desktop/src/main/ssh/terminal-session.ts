import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { createServer, Socket } from 'node:net';
import { homedir } from 'node:os';
import { Readable } from 'node:stream';
import { stripVTControlCharacters } from 'node:util';
import type { IPty, IPtyForkOptions } from 'node-pty';
import { SocksClient } from 'socks';
import { normalizeSshConnectionIdentity, validateSshPort, type SSHConnectionIdentity } from './validation.js';
import { sshCompressionArgs, sshKeepAliveArgs } from './controlmaster.js';
import { remoteSessionAgent } from './remote-session-agent.js';
import { DEFAULT_SESSION_COMMAND_TIMEOUT_MS, executeSessionCommand, type SessionCommandOptions, type SessionCommandResult } from './session-channel.js';

export const SSH_INTERACTION_REQUIRED = 'SSH authentication requires interaction in the connection terminal.';
export const SSH_PYTHON_UNAVAILABLE = 'CAIRNLY_SSH_PYTHON_UNAVAILABLE';
type Endpoint = { port: number; token: string };

export function sshTerminalHasPrompt(output: string): boolean {
  // ConPTY uses CSI X (erase characters), which Node 22's ANSI stripper
  // incompletely removes. Normalize CSI before stripping OSC and other codes.
  const withoutCsi = output.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
  return /[:?][ \t\r]*$/.test(stripVTControlCharacters(withoutCsi));
}

export function terminalSessionKey(options: SSHConnectionIdentity): string {
  const identity = normalizeSshConnectionIdentity(options);
  return JSON.stringify([identity.host, identity.user, identity.sshPort, identity.configAlias ?? '', identity.identityFile ?? '']);
}

export function terminalSessionArgs(options: SSHConnectionIdentity, socksPort: number, marker: string, runtimeLauncherRelativePath?: string): string[] {
  const identity = normalizeSshConnectionIdentity(options);
  validateSshPort(socksPort);
  if (!/^[a-zA-Z0-9-]+$/.test(marker)) throw new Error('Invalid SSH readiness marker');
  if (runtimeLauncherRelativePath && runtimeLauncherRelativePath.split('/').some((part) => !part || part === '.' || part === '..')) {
    throw new Error('Invalid remote runtime launcher path');
  }
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  const program = Buffer.from(remoteSessionAgent).toString('base64');
  const check = quote('import sys, hmac, secrets, socketserver; sys.exit(0 if sys.version_info >= (3, 6) else 1)');
  const launch = `exec "$PYTHON" -I -u -c ${quote(`import base64;exec(base64.b64decode('${program}'))`)} "$1"`;
  const script = [
    `run_session() { ${launch}; }`,
    'for PYTHON in python3 python; do',
    `  if "$PYTHON" -I -c ${check} </dev/null >/dev/null 2>&1; then run_session "$1"; fi`,
    'done',
    ...(runtimeLauncherRelativePath ? [
      `if [ -x "$HOME"/${quote(runtimeLauncherRelativePath)} ]; then`,
      `  PYTHON=$("$HOME"/${quote(runtimeLauncherRelativePath)} self python-path 2>/dev/null)`,
      `  if [ -n "$PYTHON" ] && "$PYTHON" -I -c ${check} </dev/null >/dev/null 2>&1; then run_session "$1"; fi`,
      'fi',
    ] : []),
    `printf '%s\\n' '${SSH_PYTHON_UNAVAILABLE}: This host needs Python 3.6 or newer, or a working installed Cairnly runtime. Install python3 or restore the runtime and reconnect.' >&2`,
    'exit 78',
  ].join('\n');
  const command = `exec sh -c ${quote(script)} sh ${marker}`;
  return [
    '-T', '-D', `127.0.0.1:${socksPort}`,
    '-o', 'BatchMode=no', '-o', 'ControlMaster=no', '-o', 'ControlPath=none',
    '-o', 'ControlPersist=no', '-o', 'RemoteCommand=none', '-o', 'RequestTTY=no',
    '-o', 'ExitOnForwardFailure=yes', '-o', 'ConnectTimeout=15',
    ...sshKeepAliveArgs(), ...sshCompressionArgs(),
    '-p', String(identity.sshPort),
    ...(identity.identityFile ? ['-i', identity.identityFile.replace(/^~/, homedir())] : []),
    ...(identity.user ? ['-l', identity.user] : []),
    '--', identity.target, command,
  ];
}

/** Retain possible marker fragments so even a split token never reaches the UI. */
export class TerminalSessionOutput {
  endpoint: Endpoint | undefined;
  private pending = '';
  constructor(private readonly marker: string) {}

  push(data: string): string {
    this.pending += data;
    const prefix = `${this.marker}:`;
    const start = this.pending.indexOf(prefix);
    if (start >= 0) {
      const visible = this.pending.slice(0, start);
      this.pending = this.pending.slice(start);
      const end = this.pending.indexOf('\n');
      if (end < 0) {
        if (this.pending.length > 4096) throw new Error('Invalid SSH readiness payload');
        return visible;
      }
      let endpoint: Endpoint;
      try { endpoint = JSON.parse(this.pending.slice(prefix.length, end).trim()); }
      catch { throw new Error('Invalid SSH readiness payload'); }
      if (!endpoint || !Number.isInteger(endpoint.port) || endpoint.port < 1 || endpoint.port > 65535
        || typeof endpoint.token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(endpoint.token)) {
        throw new Error('Invalid SSH readiness payload');
      }
      this.endpoint = endpoint;
      this.pending = this.pending.slice(end + 1);
      return visible + this.push('');
    }
    let retained = Math.min(prefix.length - 1, this.pending.length);
    while (retained && !prefix.startsWith(this.pending.slice(-retained))) retained--;
    const visible = this.pending.slice(0, this.pending.length - retained);
    this.pending = retained ? this.pending.slice(-retained) : '';
    return visible;
  }
}

type SessionDriver = {
  executable: string;
  env?: Record<string, string>;
  runtimeLauncherRelativePath?: string;
  spawn: (command: string, args: string[], options: IPtyForkOptions) => IPty;
};

async function availablePort(): Promise<number> {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Unable to allocate SSH port');
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return address.port;
}

/** Owns the authenticated process; terminal views only attach and detach. */
export class TerminalSshSession extends EventEmitter {
  private terminal?: IPty;
  private readonly marker = `cairnly-session-${randomUUID()}`;
  private parser = new TerminalSessionOutput(this.marker);
  private readonly sockets = new Set<Socket>();
  private readonly shutdown = new AbortController();
  private readonly processExits = new Set<Promise<void>>();
  private replayText = '';
  private failure?: Error;
  private authenticationRequired = false;
  private closed = false;
  private socksPort = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private readonly started: Promise<void>;

  constructor(readonly identity: SSHConnectionIdentity, private readonly driver: SessionDriver) {
    super();
    // Starting is deferred so consumers can attach before an immediate spawn failure.
    this.started = Promise.resolve().then(() => this.start(1));
  }

  private async start(attempt: number): Promise<void> {
    try {
      this.socksPort = await availablePort();
      if (this.closed) return;
      this.parser = new TerminalSessionOutput(this.marker);
      const env = { ...(this.driver.env ?? process.env) };
      delete env.SSH_ASKPASS;
      delete env.SSH_ASKPASS_REQUIRE;
      delete env.CAIRNLY_SSH_ASKPASS_PASSWORD;
      const terminal = this.driver.spawn(this.driver.executable, terminalSessionArgs(this.identity, this.socksPort, this.marker, this.driver.runtimeLauncherRelativePath), {
        cwd: homedir(), cols: 4096, rows: 30, name: 'xterm-256color', env,
      });
      this.terminal = terminal;
      let markExited!: () => void;
      const exited = new Promise<void>((resolve) => { markExited = resolve; });
      this.processExits.add(exited);
      let attemptOutput = '';
      this.timer = setTimeout(() => this.fail(new Error('SSH session startup timed out')), 45_000);
      terminal.onData((data) => {
        if (this.closed || this.terminal !== terminal) return;
        try {
          const wasConnected = this.connected;
          const visible = this.parser.push(data);
          if (visible) {
            attemptOutput = (attemptOutput + visible).slice(-32_768);
            this.replayText = (this.replayText + visible).slice(-32_768);
            this.emit('data', visible);
          }
          if (this.parser.endpoint) {
            clearTimeout(this.timer);
            if (!wasConnected) this.emit('ready');
          } else if (sshTerminalHasPrompt(this.replayText)) {
            if (!this.authenticationRequired) {
              this.authenticationRequired = true;
              clearTimeout(this.timer);
              this.timer = setTimeout(() => this.fail(new Error('SSH authentication timed out')), 5 * 60_000);
            }
            this.emit('authentication');
          }
        } catch (error) { this.fail(error instanceof Error ? error : new Error(String(error))); }
      });
      terminal.onExit(({ exitCode }) => {
        this.processExits.delete(exited);
        markExited();
        if (this.closed || this.terminal !== terminal) return;
        const bindFailure = /address already in use|cannot assign requested address|could not request local forwarding|failed to listen on port|cannot listen to port/i.test(attemptOutput);
        if (!this.connected && !this.authenticationRequired && attempt < 3 && bindFailure) {
          clearTimeout(this.timer);
          this.terminal = undefined;
          void this.start(attempt + 1);
          return;
        }
        this.fail(new Error(`SSH session exited (${exitCode}). ${this.replayText.trim()}`));
      });
    } catch (error) {
      this.fail(error instanceof Error ? error : new Error(String(error)));
    }
  }

  get connected(): boolean { return !!this.parser.endpoint && !this.closed; }
  get disposed(): boolean { return this.closed; }
  get replay(): string { return this.replayText; }

  async ready(interactive = false, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    await this.started;
    signal?.throwIfAborted();
    if (this.failure) throw this.failure;
    if (this.connected) return;
    if (this.authenticationRequired && !interactive) throw new Error(SSH_INTERACTION_REQUIRED);
    return new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        this.off('ready', ready); this.off('closed', closed); this.off('authentication', authentication);
        signal?.removeEventListener('abort', aborted);
      };
      const ready = () => { cleanup(); resolve(); };
      const closed = (error: Error) => { cleanup(); reject(error); };
      const authentication = () => { if (!interactive) closed(new Error(SSH_INTERACTION_REQUIRED)); };
      const aborted = () => { cleanup(); reject(signal!.reason); };
      this.on('ready', ready);
      this.on('closed', closed);
      this.on('authentication', authentication);
      signal?.addEventListener('abort', aborted, { once: true });
      if (signal?.aborted) aborted();
    });
  }

  write(data: string): void { if (!this.connected && !this.closed) this.terminal?.write(data); }

  async openSocket(port: number, signal?: AbortSignal): Promise<Socket> {
    validateSshPort(port);
    await this.ready(false, signal);
    // Own negotiating sockets too: cancellation or session teardown must not
    // leave a SOCKS handshake alive until its independent ten-second timeout.
    const socket = new Socket();
    this.sockets.add(socket);
    socket.once('close', () => this.sockets.delete(socket));
    const deadline = new AbortController();
    const lifetime = AbortSignal.any([this.shutdown.signal, deadline.signal, ...(signal ? [signal] : [])]);
    const cancel = () => socket.destroy();
    lifetime.addEventListener('abort', cancel, { once: true });
    const timer = setTimeout(() => deadline.abort(new Error('SSH SOCKS connection timed out')), 10_000);
    try {
      lifetime.throwIfAborted();
      socket.connect(this.socksPort, '127.0.0.1');
      await once(socket, 'connect', { signal: lifetime });
      lifetime.throwIfAborted();
      await SocksClient.createConnection({
        proxy: { host: '127.0.0.1', port: this.socksPort, type: 5 },
        command: 'connect', destination: { host: '127.0.0.1', port }, timeout: 10_000,
        existing_socket: socket,
      });
      lifetime.throwIfAborted();
      if (this.closed) throw new Error('SSH session was closed');
      return socket;
    } catch (error) {
      socket.destroy();
      lifetime.throwIfAborted();
      throw error;
    } finally {
      clearTimeout(timer);
      lifetime.removeEventListener('abort', cancel);
    }
  }

  async execute(command: string, options: SessionCommandOptions = {}): Promise<SessionCommandResult> {
    const timeoutMs = options.timeoutMs ?? DEFAULT_SESSION_COMMAND_TIMEOUT_MS;
    const deadline = Date.now() + timeoutMs;
    const lifetime = new AbortController();
    const cancel = () => lifetime.abort(new Error('Remote command cancelled'));
    const timer = setTimeout(() => lifetime.abort(new Error(`Remote command timed out after ${timeoutMs}ms`)), timeoutMs);
    options.signal?.addEventListener('abort', cancel, { once: true });
    if (options.signal?.aborted) cancel();
    try {
      await this.ready(false, lifetime.signal);
      const endpoint = this.parser.endpoint!;
      const socket = await this.openSocket(endpoint.port, lifetime.signal);
      return await executeSessionCommand(socket, endpoint.token, command, {
        ...options, signal: lifetime.signal, timeoutMs: Math.max(1, deadline - Date.now()),
      });
    } catch (error) {
      if (options.input instanceof Readable) options.input.destroy();
      options.output?.destroy();
      lifetime.signal.throwIfAborted();
      throw error;
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', cancel);
    }
  }

  close(): void { this.fail(new Error('SSH session was closed')); }

  /** Let native PTY callbacks finish before Electron tears down its JS environment. */
  async closeAndWait(timeoutMs = 2_000): Promise<void> {
    this.close();
    await this.started;
    if (!this.processExits.size) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.all([...this.processExits]),
        new Promise<void>((resolve) => { timer = setTimeout(resolve, timeoutMs); }),
      ]);
    } finally { clearTimeout(timer); }
  }

  private fail(error: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.failure = error;
    clearTimeout(this.timer);
    this.shutdown.abort(error);
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    try { this.terminal?.kill(); } catch { /* The PTY may already have exited. */ }
    this.emit('closed', error);
  }
}

export class TerminalSshSessionRegistry {
  private readonly sessions = new Map<string, TerminalSshSession>();
  private readonly retiring = new Set<Promise<void>>();
  constructor(private readonly driver: () => SessionDriver) {}

  get(identity: SSHConnectionIdentity): TerminalSshSession {
    const key = terminalSessionKey(identity);
    let session = this.sessions.get(key);
    if (!session || session.disposed) {
      if (session) this.retire(session);
      session = new TerminalSshSession(identity, this.driver());
      this.sessions.set(key, session);
    }
    return session;
  }

  close(identity: SSHConnectionIdentity): void {
    const key = terminalSessionKey(identity);
    const session = this.sessions.get(key);
    if (session) this.retire(session);
    this.sessions.delete(key);
  }

  private retire(session: TerminalSshSession): void {
    const closing = session.closeAndWait();
    this.retiring.add(closing);
    void closing.finally(() => this.retiring.delete(closing));
  }

  async closeAll(): Promise<void> {
    for (const session of this.sessions.values()) this.retire(session);
    this.sessions.clear();
    await Promise.all([...this.retiring]);
  }
}
