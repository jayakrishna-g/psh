const assert = require('node:assert/strict');
const http = require('node:http');
const zlib = require('node:zlib');
const { app, session } = require('electron');
require('tsx/cjs');
app.setPath('userData', process.argv[2]);
app.disableHardwareAcceleration();
app.commandLine.appendSwitch('host-resolver-rules', 'MAP api.audit.test 127.0.0.1, MAP other.audit.test 127.0.0.1');
const { desktopHttp } = require('../../src/main/net/desktop-fetch.ts');
const sockets = new Set();
const seen = [];
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://fixture');
  seen.push({ path: url.pathname, headers: req.headers });
  if (url.pathname === '/redirect') {
    const host = url.searchParams.get('cross') === '1' ? 'other.audit.test' : 'api.audit.test';
    return res.writeHead(Number(url.searchParams.get('status')), { location: `http://${host}:${server.address().port}/echo` }).end();
  }
  if (url.pathname === '/cookie') return res.writeHead(200, { 'set-cookie': 'audit=synthetic; Path=/' }).end('set');
  if (url.pathname === '/gzip') return res.writeHead(200, { 'content-encoding': 'gzip' }).end(zlib.gzipSync('decoded'));
  if (url.pathname === '/stream') { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write('data: first\n\n'); return; }
  if (url.pathname === '/stall') return;
  if (url.pathname === '/error') return res.writeHead(503).end('unavailable');
  let body = ''; for await (const chunk of req) body += chunk;
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify({ headers: req.headers, method: req.method, body }));
});
server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
app.whenReady().then(async () => {
  await session.defaultSession.setProxy({ mode: 'direct' });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://api.audit.test:${server.address().port}`;
  // Canonical authenticated endpoints retain headers and bodies.
  const posted = await (await desktopHttp(base + '/echo', { method: 'POST', headers: { authorization: 'Bearer synthetic' }, json: { ok: true } })).json();
  assert.equal(posted.headers.authorization, 'Bearer synthetic');
  assert.equal(posted.body, '{"ok":true}');
  for (const status of [301, 302, 303, 307, 308]) {
    for (const cross of [0, 1]) {
      for (const header of ['Authorization', 'PRIVATE-TOKEN', 'X-API-Key']) {
        const before = seen.filter(x => x.path === '/echo').length;
        await assert.rejects(desktopHttp(`${base}/redirect?status=${status}&cross=${cross}`, { headers: { [header]: 'synthetic' } }));
        assert.equal(seen.filter(x => x.path === '/echo').length, before, 'credential-bearing redirects must never reach the target');
      }
      const response = await desktopHttp(`${base}/redirect?status=${status}&cross=${cross}`);
      assert.equal(response.status, 200, 'anonymous artifact redirects remain supported');
      await response.body.cancel();
    }
  }
  for (const status of [303, 307, 308]) {
    const before = seen.filter(x => x.path === '/echo').length;
    await assert.rejects(desktopHttp(`${base}/redirect?status=${status}&cross=1`, {
      method: 'POST', headers: { authorization: 'Bearer synthetic' }, json: { token: 'synthetic-body' },
    }));
    assert.equal(seen.filter(x => x.path === '/echo').length, before, 'do not replay credential-bearing mutations');
  }
  // Browser cookie state must not silently authenticate machine API calls.
  await session.defaultSession.cookies.set({ url: base, name: 'audit', value: 'synthetic' });
  assert.equal((await (await desktopHttp(base + '/echo')).json()).headers.cookie, undefined);
  const included = await (await desktopHttp(base + '/echo', { credentials: 'include' })).json();
  assert.equal(included.headers.cookie, 'audit=synthetic');
  await assert.rejects(desktopHttp(base + '/redirect?status=302&cross=1', { credentials: 'include' }));
  const form = new FormData(); form.append('field', 'value'); form.append('file', new Blob(['file-content']), 'fixture.txt');
  const multipart = await (await desktopHttp(base + '/echo', { method: 'POST', body: form })).json();
  assert.match(multipart.headers['content-type'], /multipart\/form-data; boundary=/);
  assert.match(multipart.body, /file-content/);
  assert.equal(await (await desktopHttp(base + '/gzip')).text(), 'decoded');
  assert.equal((await desktopHttp(base + '/error')).status, 503, 'raw caller owns status handling');
  const controller = new AbortController();
  const response = await desktopHttp(base + '/stream', { signal: controller.signal });
  const reader = response.body.getReader();
  assert.match(new TextDecoder().decode((await reader.read()).value), /first/);
  controller.abort(); await assert.rejects(reader.read(), { name: 'AbortError' });
  await assert.rejects(desktopHttp(base + '/stall', { signal: AbortSignal.timeout(100) }));
  // Real loopback still uses Node's stack and does not acquire browser cookies.
  const local = await (await desktopHttp(`http://127.0.0.1:${server.address().port}/echo`)).json();
  assert.equal(local.headers.cookie, undefined);
  assert.doesNotMatch(local.headers['user-agent'], /Mozilla/);
  console.log('native HTTP redirects, credentials, bodies, streaming and cancellation passed');
  for (const socket of sockets) socket.destroy(); server.close(); app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
