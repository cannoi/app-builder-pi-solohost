import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import http from 'node:http';
import { isPublicAddress, createSandboxEgressProxy } from '../src/runtime/sandbox-egress-proxy.js';

 test('egress proxy rejects private, loopback, link-local and reserved addresses', () => {
  for (const ip of ['127.0.0.1', '10.0.0.1', '172.16.0.1', '192.168.1.1', '169.254.1.1', '100.64.0.1', '198.51.100.2', '203.0.113.4', '::1', 'fd00::1', 'fe80::1', '2001:db8::1']) assert.equal(isPublicAddress(ip), false, ip);
  for (const ip of ['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111']) assert.equal(isPublicAddress(ip), true, ip);
});

test('egress proxy allows only allowlisted CONNECT destinations and blocks private DNS answers', async () => {
  let connectCalled = false;
  const server = createSandboxEgressProxy({ allowlist: ['registry.npmjs.org'], lookup: async () => [{ address: '127.0.0.1', family: 4 }], connect: () => { connectCalled = true; throw new Error('must not connect'); } });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const response = await new Promise((resolve, reject) => {
      const socket = net.connect(server.address().port, '127.0.0.1', () => socket.write('CONNECT registry.npmjs.org:443 HTTP/1.1\r\nHost: registry.npmjs.org:443\r\n\r\n'));
      let data = '';
      socket.on('data', (chunk) => { data += chunk.toString(); if (data.includes('\r\n\r\n')) { socket.destroy(); resolve(data); } });
      socket.on('error', reject);
      setTimeout(() => { socket.destroy(); reject(new Error('proxy response timeout')); }, 1500).unref();
    });
    assert.match(response, /502 Bad Gateway/);
    assert.equal(connectCalled, false);
  } finally { await new Promise((resolve) => server.close(resolve)); }
});

test('egress proxy relays only the fixed authenticated worker route', async () => {
  const upstream = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ path: req.url, authorization: req.headers.authorization }));
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const proxy = createSandboxEgressProxy({ allowlist: [], workerHost: '127.0.0.1', workerPort: upstream.address().port });
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  try {
    const response = await fetch(`http://127.0.0.1:${proxy.address().port}/worker/v1/execute`, {
      method: 'POST', headers: { authorization: 'Bearer test-token-with-at-least-32-characters-123456', 'content-type': 'application/json' }, body: '{}',
    });
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.equal(body.path, '/v1/execute');
    assert.match(body.authorization, /^Bearer test-token-/);
  } finally {
    await new Promise((resolve) => proxy.close(resolve));
    await new Promise((resolve) => upstream.close(resolve));
  }
});
