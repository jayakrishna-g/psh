import { fork, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { app } from 'electron';
import log from 'electron-log/main.js';
import type {
  DesktopMcpCancelRequest,
  DesktopMcpParentMessage,
  DesktopMcpReadyMessage,
  DesktopMcpToolRequest,
} from '../../../shared/desktop-mcp-types.js';
import {
  DESKTOP_MCP_PATH,
  CAIRNLY_DESKTOP_MCP_HOST_ENV,
  CAIRNLY_DESKTOP_MCP_PORT_ENV,
  CAIRNLY_DESKTOP_MCP_TOKEN_ENV,
  CAIRNLY_DESKTOP_MCP_URL_ENV,
} from '../../../shared/desktop-mcp-types.js';
import type { DesktopMcpToolRouter } from './DesktopMcpToolRouter.js';
import { isRecord } from '../../../shared/object-guards.js';

export type DesktopMcpConnectionInfo = {
  host: string;
  port: number;
  url: string;
  token: string;
};

export type DesktopMcpProcessHostOptions = {
  processEntry?: string;
  host?: string;
};

export class DesktopMcpProcessHost {
  private readonly host: string;
  private readonly processEntry: string;
  private child: ChildProcess | null = null;
  private connectionInfo: DesktopMcpConnectionInfo | null = null;
  private startPromise: Promise<DesktopMcpConnectionInfo> | null = null;

  constructor(
    private readonly router: DesktopMcpToolRouter,
    options: DesktopMcpProcessHostOptions = {},
  ) {
    this.host = options.host ?? '127.0.0.1';
    this.processEntry = options.processEntry ?? defaultDesktopMcpProcessEntry();
  }

  ensureStarted(): Promise<DesktopMcpConnectionInfo> {
    if (this.connectionInfo) return Promise.resolve(this.connectionInfo);
    if (this.startPromise) return this.startPromise;
    this.startPromise = this.start().catch((error) => {
      this.startPromise = null;
      throw error;
    });
    return this.startPromise;
  }

  getConnectionInfo(): DesktopMcpConnectionInfo | null {
    return this.connectionInfo ? { ...this.connectionInfo } : null;
  }

  stop(): void {
    this.startPromise = null;
    this.connectionInfo = null;
    delete process.env[CAIRNLY_DESKTOP_MCP_URL_ENV];
    delete process.env[CAIRNLY_DESKTOP_MCP_TOKEN_ENV];
    const child = this.child;
    this.child = null;
    if (!child || child.killed) return;
    child.removeAllListeners();
    child.kill();
  }

  private async start(): Promise<DesktopMcpConnectionInfo> {
    const port = await reserveEphemeralPort(this.host);
    const token = randomBytes(32).toString('base64url');
    const url = `http://${this.host}:${port}${DESKTOP_MCP_PATH}`;
    const child = fork(this.processEntry, [], {
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        [CAIRNLY_DESKTOP_MCP_HOST_ENV]: this.host,
        [CAIRNLY_DESKTOP_MCP_PORT_ENV]: String(port),
        [CAIRNLY_DESKTOP_MCP_TOKEN_ENV]: token,
      },
      execArgv: [],
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    this.child = child;
    this.attachLogging(child);

    let ready: DesktopMcpReadyMessage;
    try {
      ready = await waitForReady(child);
    } catch (error) {
      if (this.child === child) this.child = null;
      if (!child.killed) child.kill();
      throw error;
    }
    const info: DesktopMcpConnectionInfo = {
      host: this.host,
      port,
      url: ready.url,
      token,
    };
    this.connectionInfo = info;
    process.env[CAIRNLY_DESKTOP_MCP_URL_ENV] = info.url;
    process.env[CAIRNLY_DESKTOP_MCP_TOKEN_ENV] = info.token;
    child.on('message', (message) => {
      void this.handleChildMessage(message);
    });
    child.once('exit', (code, signal) => {
      if (this.child === child) {
        this.child = null;
        this.connectionInfo = null;
        this.startPromise = null;
        delete process.env[CAIRNLY_DESKTOP_MCP_URL_ENV];
        delete process.env[CAIRNLY_DESKTOP_MCP_TOKEN_ENV];
      }
      log.warn('[desktop-mcp] process exited', { code, signal });
    });
    log.info('[desktop-mcp] started', { url: info.url });
    return info;
  }

  private attachLogging(child: ChildProcess): void {
    child.stdout?.setEncoding('utf-8');
    child.stdout?.on('data', (chunk: string) => {
      for (const line of chunk.split(/\r?\n/)) {
        if (line.trim()) log.info('[desktop-mcp]', line);
      }
    });
    child.stderr?.setEncoding('utf-8');
    child.stderr?.on('data', (chunk: string) => {
      for (const line of chunk.split(/\r?\n/)) {
        if (line.trim()) log.warn('[desktop-mcp]', line);
      }
    });
  }

  private async handleChildMessage(message: unknown): Promise<void> {
    if (isCancelRequest(message)) {
      this.handleCancelRequest(message);
      return;
    }
    if (!isToolRequest(message)) return;
    try {
      const result = await this.router.call(message.toolName, message.input, message.context);
      this.send({
        type: 'tool-response',
        requestId: message.requestId,
        ok: true,
        result,
      });
    } catch (error) {
      this.send({
        type: 'tool-response',
        requestId: message.requestId,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private handleCancelRequest(message: DesktopMcpCancelRequest): void {
    try {
      const abortedCount = this.router.cancel(message.context);
      this.send({
        type: 'cancel-response',
        requestId: message.requestId,
        ok: true,
        abortedCount,
      });
    } catch (error) {
      this.send({
        type: 'cancel-response',
        requestId: message.requestId,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private send(message: DesktopMcpParentMessage): void {
    const child = this.child;
    if (!child || !child.connected) return;
    child.send(message);
  }
}

function defaultDesktopMcpProcessEntry(): string {
  return join(app.getAppPath(), 'out', 'main', 'desktopMcpProcess.js');
}

async function reserveEphemeralPort(host: string): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, host, () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close();
        reject(new Error('Failed to reserve a desktop MCP port.'));
        return;
      }
      const port = address.port;
      server.close((error) => {
        if (error) reject(error);
        else resolve(port);
      });
    });
  });
}

function waitForReady(child: ChildProcess): Promise<DesktopMcpReadyMessage> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('Desktop MCP process did not become ready.'));
    }, 10_000);

    const onMessage = (message: unknown): void => {
      if (!isReadyMessage(message)) return;
      cleanup();
      resolve(message);
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
      cleanup();
      reject(new Error(`Desktop MCP process exited before ready (${code ?? signal ?? 'unknown'}).`));
    };
    const onError = (error: Error): void => {
      cleanup();
      reject(error);
    };
    const cleanup = (): void => {
      clearTimeout(timer);
      child.off('message', onMessage);
      child.off('exit', onExit);
      child.off('error', onError);
    };

    child.on('message', onMessage);
    child.once('exit', onExit);
    child.once('error', onError);
  });
}

function isReadyMessage(message: unknown): message is DesktopMcpReadyMessage {
  return isRecord(message) && message.type === 'ready' && typeof message.url === 'string';
}

function isToolRequest(message: unknown): message is DesktopMcpToolRequest {
  return isRecord(message)
    && message.type === 'tool-request'
    && typeof message.requestId === 'string'
    && typeof message.toolName === 'string'
    && isRecord(message.context);
}

function isCancelRequest(message: unknown): message is DesktopMcpCancelRequest {
  return isRecord(message)
    && message.type === 'cancel-request'
    && typeof message.requestId === 'string'
    && isRecord(message.context);
}
