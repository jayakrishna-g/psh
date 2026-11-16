import { createServer, connect, type Socket } from 'node:net';
import { Transform } from 'node:stream';
import type { TestContext } from 'node:test';

/** Own a loopback-only TCP hop so outages do not alter Socket.IO internals. */
export async function networkProxy(t: TestContext, upstreamUrl: string) {
	const upstream = new URL(upstreamUrl);
	if (upstream.hostname !== '127.0.0.1') throw new Error('Test proxy only permits loopback');
	const connections = new Set<Socket>();
	let online = true;
	let blackholed = false;
	const server = createServer((client) => {
		if (!online) { client.destroy(); return; }
		const remote = connect(Number(upstream.port), '127.0.0.1');
		connections.add(client).add(remote);
		client.on('error', () => remote.destroy());
		remote.on('error', () => client.destroy());
		client.on('close', () => { connections.delete(client); remote.destroy(); });
		remote.on('close', () => { connections.delete(remote); client.destroy(); });
		// Keep both TCP connections open while swallowing traffic. Neither
		// client nor Runtime receives a synthetic close: heartbeat detection
		// must discover the half-open path itself.
		const forward = () => new Transform({
			transform(chunk, _encoding, callback) { callback(null, blackholed ? undefined : chunk); },
		});
		client.pipe(forward()).pipe(remote);
		remote.pipe(forward()).pipe(client);
	});
	await new Promise<void>((resolve, reject) => {
		server.once('error', reject);
		server.listen(0, '127.0.0.1', resolve);
	});
	const closeConnections = () => { for (const connection of connections) connection.destroy(); };
	t.after(async () => {
		online = false;
		closeConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});
	const address = server.address();
	if (!address || typeof address === 'string') throw new Error('Expected loopback TCP address');
	return {
		url: `http://127.0.0.1:${address.port}`,
		disconnect: () => { online = false; closeConnections(); },
		blackhole: () => { blackholed = true; },
		reconnect: () => { online = true; blackholed = false; },
	};
}
