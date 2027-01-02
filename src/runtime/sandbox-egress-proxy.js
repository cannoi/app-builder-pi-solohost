/** Minimal outbound CONNECT proxy for sandbox package registries only. */
import http from 'node:http';
import net from 'node:net';
import dns from 'node:dns/promises';
import { isIP } from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const DEFAULT_HOSTS = [
  'registry.npmjs.org', 'registry.yarnpkg.com', 'pypi.org', 'files.pythonhosted.org',
  'github.com', 'codeload.github.com', 'objects.githubusercontent.com', 'raw.githubusercontent.com',
  'proxy.golang.org', 'sum.golang.org', 'storage.googleapis.com', 'repo.maven.apache.org',
  'repo1.maven.org', 'repo.packagist.org', 'packagist.org',
];

export function isPublicAddress(address) {
  const family = isIP(address);
  if (family === 4) {
    const p = address.split('.').map(Number);
    if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
    const [a, b] = p;
    if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
    if (a === 169 && b === 254) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && (b === 0 || b === 168)) return false;
    if (a === 198 && b === 51) return false;
    if (a === 203 && b === 0 && p[2] === 113) return false;
    if (a === 100 && b >= 64 && b <= 127) return false;
    if (a === 198 && (b === 18 || b === 19)) return false;
    return true;
  }
  if (family === 6) {
    const v = address.toLowerCase();
    if (v === '::' || v === '::1' || v.startsWith('fc') || v.startsWith('fd') || /^fe[89ab]/.test(v) || v.startsWith('::ffff:') || v.startsWith('ff') || v.startsWith('2001:db8:') || v.startsWith('2001:0:')) return false;
    return true;
  }
  return false;
}

export function createSandboxEgressProxy({
  allowlist = String(process.env.SANDBOX_EGRESS_ALLOWLIST || DEFAULT_HOSTS.join(',')).split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
  lookup = dns.lookup,
  connect = net.connect,
  maxConnections = 64,
  workerHost = process.env.SANDBOX_WORKER_UPSTREAM_HOST || 'sandbox-worker',
  workerPort = Number(process.env.SANDBOX_WORKER_UPSTREAM_PORT || 8091),
  requestImpl = http.request,
} = {}) {
  let active = 0;
  const allowed = new Set(allowlist);
  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/health') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}'); return; }
    const workerPath = req.url === '/worker/health' && req.method === 'GET'
      ? '/health'
      : (req.url === '/worker/v1/execute' && req.method === 'POST' ? '/v1/execute' : null);
    if (workerPath) {
      if (req.method === 'POST' && !/^Bearer\s+\S{32,}$/i.test(String(req.headers.authorization || ''))) {
        res.writeHead(401, { connection: 'close' }); res.end('Unauthorized'); return;
      }
      const headers = { ...req.headers, host: `${workerHost}:${workerPort}` };
      delete headers['proxy-authorization'];
      const upstream = requestImpl({ hostname: workerHost, port: workerPort, path: workerPath, method: req.method, headers, timeout: 300000 });
      upstream.on('response', (response) => {
        res.writeHead(response.statusCode || 502, response.headers);
        response.pipe(res);
      });
      req.on('aborted', () => upstream.destroy());
      res.on('close', () => { if (!res.writableEnded) upstream.destroy(); });
      upstream.on('error', () => { if (!res.headersSent) { res.writeHead(502, { connection: 'close' }); res.end('Worker unavailable'); } else res.destroy(); });
      req.pipe(upstream);
      return;
    }
    res.writeHead(405, { connection: 'close' }); res.end('CONNECT or worker relay only');
  });
  server.on('connect', async (req, client, head) => {
    const [rawHost, rawPort] = String(req.url || '').split(':');
    const host = String(rawHost || '').toLowerCase().replace(/\.$/, '');
    const port = Number(rawPort || 443);
    if (!allowed.has(host) || port !== 443 || isIP(host) || active >= maxConnections) {
      client.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); client.destroy(); return;
    }
    active += 1;
    let upstream = null;
    let released = false;
    const release = () => { if (!released) { released = true; active = Math.max(0, active - 1); } };
    client.once('close', release);
    client.on('error', () => upstream?.destroy());
    try {
      const addresses = await lookup(host, { all: true, verbatim: true });
      const publicAddress = addresses.find((item) => isPublicAddress(item.address));
      if (!publicAddress || addresses.some((item) => !isPublicAddress(item.address))) throw new Error('DNS address rejected');
      upstream = connect({ host: publicAddress.address, port, family: publicAddress.family });
      const timeout = setTimeout(() => upstream.destroy(new Error('upstream timeout')), 15000);
      timeout.unref?.();
      upstream.once('connect', () => {
        clearTimeout(timeout);
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head?.length) upstream.write(head);
        upstream.pipe(client);
        client.pipe(upstream);
      });
      upstream.once('error', () => { client.destroy(); });
      client.once('close', () => { upstream?.destroy(); release(); });
      upstream.once('close', () => { if (!client.destroyed) client.destroy(); });
    } catch {
      upstream?.destroy();
      release();
      client.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
      client.destroy();
    }
  });
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const port = Math.max(1024, Math.min(Number(process.env.PORT || 3128), 65535));
  const server = createSandboxEgressProxy();
  server.listen(port, '0.0.0.0', () => console.log(`[sandbox-egress] allowlisted CONNECT proxy on ${port}`));
  const shutdown = () => server.close(() => process.exit(0));
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
