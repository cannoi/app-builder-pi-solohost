import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close((e) => (e ? reject(e) : resolve(p)));
    });
    s.on('error', reject);
  });
}

function reqJson(port, method, reqPath, body = null) {
  return new Promise((resolve, reject) => {
    const raw = body == null ? null : JSON.stringify(body);
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path: reqPath,
      headers: raw ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(raw) } : {},
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode, json: JSON.parse(text || 'null') });
      });
    });
    req.on('error', reject);
    if (raw) req.write(raw);
    req.end();
  });
}

async function startChild(cwd, entry, dataDir) {
  const port = await getFreePort();
  const child = spawn(process.execPath, [entry], {
    cwd,
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', DATA_DIR: dataDir },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const deadline = Date.now() + 6000;
  while (Date.now() < deadline) {
    try {
      const h = await reqJson(port, 'GET', '/health');
      if (h.status === 200) return { child, port };
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  child.kill('SIGKILL');
  throw new Error(`Failed starting ${cwd}`);
}

async function stopChild(child) {
  if (!child || child.exitCode !== null) return;
  child.kill('SIGTERM');
  await new Promise((r) => {
    const t = setTimeout(r, 1500);
    child.once('exit', () => { clearTimeout(t); r(); });
  });
  if (child.exitCode === null) child.kill('SIGKILL');
}

test('BEFORE vs AFTER persistence: volatile RAM loses data on restart whereas std-business-crm & domain-clinic persist 100%', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'persist-proof-'));
  const tmpData = path.join(tmpRoot, 'data');
  const volatileDir = path.join(tmpRoot, 'volatile-ram');
  const children = [];
  try {
    await fs.mkdir(tmpData, { recursive: true });
    await fs.mkdir(volatileDir, { recursive: true });
    await fs.writeFile(path.join(volatileDir, 'package.json'), JSON.stringify({ name: 'volatile-ram-fixture', type: 'module' }), 'utf8');
    await fs.writeFile(path.join(volatileDir, 'server.js'), `
      import http from 'node:http';
      const contacts = [];
      const server = http.createServer(async (req, res) => {
        if (req.url === '/health') { res.writeHead(200, {'Content-Type':'application/json'}); return res.end('{"ok":true}'); }
        if (req.url === '/api/contacts' && req.method === 'POST') {
          let raw = ''; for await (const c of req) raw += c;
          contacts.push(JSON.parse(raw || '{}'));
          res.writeHead(201, {'Content-Type':'application/json'}); return res.end('{"ok":true}');
        }
        if (req.url === '/api/contacts' && req.method === 'GET') {
          res.writeHead(200, {'Content-Type':'application/json'}); return res.end(JSON.stringify({ items: contacts }));
        }
        res.writeHead(404); res.end();
      });
      server.listen(Number(process.env.PORT || 8080), '127.0.0.1');
    `, 'utf8');

    // 1. Volatile RAM baseline -> loses record across restart
    const l1 = await startChild(volatileDir, 'server.js', tmpData);
    children.push(l1.child);
    await reqJson(l1.port, 'POST', '/api/contacts', { name: 'VolatileLead', email: 'v@example.com' });
    const l1List = await reqJson(l1.port, 'GET', '/api/contacts');
    assert.equal(JSON.stringify(l1List.json).includes('VolatileLead'), true);
    await stopChild(l1.child);

    const l2 = await startChild(volatileDir, 'server.js', tmpData);
    children.push(l2.child);
    const l2List = await reqJson(l2.port, 'GET', '/api/contacts');
    assert.equal(JSON.stringify(l2List.json).includes('VolatileLead'), false, 'Volatile RAM control should lose record across restart');
    await stopChild(l2.child);

    // 2. Upgraded std-business-crm (disk data/items.json) -> survives SIGTERM restart
    const crmDir = path.join(ROOT, 'templates', 'std-business-crm');
    const crm1 = await startChild(crmDir, 'src/server.js', tmpData);
    children.push(crm1.child);
    const crmMarker = `PersistLead_${Date.now()}`;
    const crmPost = await reqJson(crm1.port, 'POST', '/api/contacts', { name: crmMarker, email: 'p@example.com' });
    assert.equal(crmPost.status, 201);
    await stopChild(crm1.child);

    const crm2 = await startChild(crmDir, 'src/server.js', tmpData);
    children.push(crm2.child);
    const crmList = await reqJson(crm2.port, 'GET', '/api/contacts');
    assert.equal(JSON.stringify(crmList.json).includes(crmMarker), true, 'Upgraded std-business-crm MUST retain record across SIGTERM restart');
    await stopChild(crm2.child);

    // 3. Domain-clinic (SQLite /data/app.db) -> survives SIGTERM restart on same DATA_DIR
    const clinicDir = path.join(ROOT, 'templates', 'domains', 'clinic');
    const c1 = await startChild(clinicDir, 'src/server.js', tmpData);
    children.push(c1.child);
    const marker = `MiloPatient_${Date.now()}`;
    const postRes = await reqJson(c1.port, 'POST', '/api/patients', {
      name: marker,
      species: 'Dog',
      owner_name: 'Linh Nguyen',
      status: 'waiting',
    });
    assert.equal(postRes.status, 201);
    await stopChild(c1.child);

    const c2 = await startChild(clinicDir, 'src/server.js', tmpData);
    children.push(c2.child);
    const c2List = await reqJson(c2.port, 'GET', '/api/patients');
    assert.equal(c2List.status, 200);
    assert.equal(JSON.stringify(c2List.json).includes(marker), true, 'New SQLite template MUST retain record across SIGTERM restart');
    await stopChild(c2.child);
  } finally {
    for (const c of children) {
      await stopChild(c).catch(() => {});
    }
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});
