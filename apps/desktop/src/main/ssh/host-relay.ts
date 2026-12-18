import http, { type IncomingHttpHeaders, type IncomingMessage } from 'node:http';
import net, { type Socket } from 'node:net';
import type { Duplex } from 'node:stream';

export type HostRelayEndpoint = {
  localPort: number;
  runtimeUrl: string;
};

export interface HostRelayController {
  ensure(id: string): Promise<HostRelayEndpoint>;
  setUpstream(id: string, port: number | null): void;
  getRuntimeUrl(id: string): string | null;
  getLocalPort(id: string): number | null;
  release(id: string): Promise<void>;
  closeAll(): Promise<void>;
}

type RelayEntry = HostRelayEndpoint & {
  server: http.Server;
  upstreamPort: number | null;
  sockets: Set<Socket>;
};

function writeUnavailable(socket: Duplex): void {
  if (socket.destroyed || !socket.writable) return;
  try {
    socket.end(
      'HTTP/1.1 503 Service Unavailable\r\n'
        + 'Content-Type: application/json\r\n'
        + 'Retry-After: 1\r\n'
        + 'Connection: close\r\n'
        + '\r\n'
        + '{"error":"remote_runtime_reconnecting"}',
    );
  } catch {
    socket.destroy();
  }
}

function writeSocket(socket: Duplex, data: string | Buffer): boolean {
  if (socket.destroyed || !socket.writable) return false;
  try {
    socket.write(data);
    return true;
  } catch {
    socket.destroy();
    return false;
  }
}

function writeUpgradeResponse(socket: Duplex, response: IncomingMessage): boolean {
  const lines = [
    `HTTP/${response.httpVersion} ${response.statusCode ?? 502} ${response.statusMessage ?? ''}\r\n`,
  ];
  for (let index = 0; index < response.rawHeaders.length; index += 2) {
    lines.push(`${response.rawHeaders[index]}: ${response.rawHeaders[index + 1]}\r\n`);
  }
  lines.push('\r\n');
  return writeSocket(socket, lines.join(''));
}

function upstreamHeaders(headers: IncomingHttpHeaders, port: number): IncomingHttpHeaders {
  return {
    ...headers,
    host: `127.0.0.1:${port}`,
  };
}

/**
 * Keeps one renderer-facing loopback endpoint alive for each SSH host while
 * replaceable SSH forwards are swapped behind it.
 */
export class HostRelayManager implements HostRelayController {
  private readonly entries = new Map<string, RelayEntry>();
  private readonly pending = new Map<string, Promise<RelayEntry>>();

  async ensure(id: string): Promise<HostRelayEndpoint> {
    const existing = this.entries.get(id);
    if (existing) return { localPort: existing.localPort, runtimeUrl: existing.runtimeUrl };

    const pending = this.pending.get(id);
    if (pending) {
      const entry = await pending;
      return { localPort: entry.localPort, runtimeUrl: entry.runtimeUrl };
    }

    const creating = this.create(id);
    this.pending.set(id, creating);
    try {
      const entry = await creating;
      return { localPort: entry.localPort, runtimeUrl: entry.runtimeUrl };
    } finally {
      if (this.pending.get(id) === creating) this.pending.delete(id);
    }
  }

  private create(id: string): Promise<RelayEntry> {
    return new Promise((resolve, reject) => {
      let entry: RelayEntry | null = null;
      const server = http.createServer((request, response) => {
        const upstreamPort = entry?.upstreamPort ?? null;
        if (!upstreamPort) {
          response.writeHead(503, {
            'Content-Type': 'application/json',
            'Retry-After': '1',
            Connection: 'close',
          });
          response.end('{"error":"remote_runtime_reconnecting"}');
          return;
        }

        const upstream = http.request({
          host: '127.0.0.1',
          port: upstreamPort,
          method: request.method,
          path: request.url,
          headers: upstreamHeaders(request.headers, upstreamPort),
        }, (upstreamResponse) => {
          upstreamResponse.on('error', () => response.destroy());
          if (response.destroyed) {
            upstreamResponse.destroy();
            return;
          }
          response.writeHead(
            upstreamResponse.statusCode ?? 502,
            upstreamResponse.statusMessage,
            upstreamResponse.headers,
          );
          upstreamResponse.pipe(response);
        });
        upstream.on('error', () => {
          if (response.destroyed) return;
          if (!response.headersSent) {
            response.writeHead(503, {
              'Content-Type': 'application/json',
              'Retry-After': '1',
              Connection: 'close',
            });
          }
          response.end('{"error":"remote_runtime_reconnecting"}');
        });
        request.once('aborted', () => upstream.destroy());
        response.once('close', () => {
          if (!response.writableEnded) upstream.destroy();
        });
        request.pipe(upstream);
      });

      server.on('upgrade', (request, socket, head) => {
        const upstreamPort = entry?.upstreamPort ?? null;
        if (!upstreamPort) {
          writeUnavailable(socket);
          return;
        }

        const upstream = http.request({
          host: '127.0.0.1',
          port: upstreamPort,
          method: request.method,
          path: request.url,
          headers: upstreamHeaders(request.headers, upstreamPort),
        });
        socket.once('close', () => upstream.destroy());
        upstream.on('upgrade', (upstreamResponse, upstreamSocket, upstreamHead) => {
          upstreamSocket.on('error', () => socket.destroy());
          if (!writeUpgradeResponse(socket, upstreamResponse)) {
            upstreamSocket.destroy();
            return;
          }
          if (head.length > 0 && !writeSocket(upstreamSocket, head)) {
            socket.destroy();
            return;
          }
          if (upstreamHead.length > 0 && !writeSocket(socket, upstreamHead)) {
            upstreamSocket.destroy();
            return;
          }
          upstreamSocket.pipe(socket);
          socket.pipe(upstreamSocket);
        });
        upstream.on('response', (upstreamResponse) => {
          upstreamResponse.on('error', () => socket.destroy());
          if (!writeUpgradeResponse(socket, upstreamResponse)) {
            upstreamResponse.destroy();
            return;
          }
          upstreamResponse.pipe(socket);
        });
        upstream.on('error', () => writeUnavailable(socket));
        upstream.end();
      });

      server.on('connection', (socket) => {
        entry?.sockets.add(socket);
        // Renderer reloads and reconnects routinely reset in-flight sockets.
        // Treat transport errors as connection-local instead of crashing main.
        socket.on('error', () => socket.destroy());
        socket.once('close', () => entry?.sockets.delete(socket));
      });
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        const address = server.address();
        if (!address || typeof address === 'string') {
          server.close();
          reject(new Error('Could not determine SSH host relay port.'));
          return;
        }
        entry = {
          server,
          localPort: address.port,
          runtimeUrl: `http://127.0.0.1:${address.port}`,
          upstreamPort: null,
          sockets: new Set(),
        };
        this.entries.set(id, entry);
        server.unref();
        resolve(entry);
      });
    });
  }

  setUpstream(id: string, port: number | null): void {
    const entry = this.entries.get(id);
    if (!entry || entry.upstreamPort === port) return;
    entry.upstreamPort = port;
    for (const socket of entry.sockets) socket.destroy();
  }

  getRuntimeUrl(id: string): string | null {
    return this.entries.get(id)?.runtimeUrl ?? null;
  }

  getLocalPort(id: string): number | null {
    return this.entries.get(id)?.localPort ?? null;
  }

  async release(id: string): Promise<void> {
    const creating = this.pending.get(id);
    if (creating) {
      try {
        await creating;
      } catch {
        return;
      }
    }
    const entry = this.entries.get(id);
    if (!entry) return;
    this.entries.delete(id);
    for (const socket of entry.sockets) socket.destroy();
    await new Promise<void>((resolve) => entry.server.close(() => resolve()));
  }

  async closeAll(): Promise<void> {
    await Promise.all([...new Set([
      ...this.entries.keys(),
      ...this.pending.keys(),
    ])].map((id) => this.release(id)));
  }
}
