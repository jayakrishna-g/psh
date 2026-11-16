import { once } from 'node:events';
import { createServer, type Socket } from 'node:net';

/** Adapt SOCKS channels to the stable HTTP relay without another SSH process. */
export async function createRuntimeForward(session: { openSocket(port: number): Promise<Socket> }, remotePort: number) {
  const sockets = new Set<Socket>();
  let closed = false;
  const server = createServer((local) => {
    sockets.add(local);
    local.pause();
    local.once('close', () => sockets.delete(local));
    local.on('error', () => local.destroy());
    void session.openSocket(remotePort).then((remote) => {
      if (closed || local.destroyed) { remote.destroy(); return; }
      sockets.add(remote);
      remote.once('close', () => { sockets.delete(remote); local.destroy(); });
      remote.on('error', () => local.destroy());
      local.once('close', () => remote.destroy());
      local.pipe(remote).pipe(local);
      local.resume();
    }).catch(() => local.destroy());
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') { server.close(); throw new Error('Unable to allocate runtime forward'); }
  server.unref();
  let closing: Promise<void> | undefined;
  return {
    localPort: address.port,
    close(): Promise<void> {
      if (closing) return closing;
      closed = true;
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      closing = new Promise<void>((resolve) => server.close(() => resolve()));
      return closing;
    },
  };
}
