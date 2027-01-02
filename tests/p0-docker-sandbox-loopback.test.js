import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execNamed, supportsLinuxNamespaceSandbox } from '../src/engineering/executor/exec.js';

test('P0 sandbox runs child-process loopback tests inside Linux namespace without disabling isolation', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p0-sandbox-lo-'));
  try {
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
      name: 'sandbox-lo-probe',
      version: '1.0.0',
      type: 'module',
      scripts: { test: 'node --test lo.test.js' },
    }));
    fs.writeFileSync(path.join(dir, 'lo.test.js'), `import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
test('loopback works in sandbox', async () => {
  const s = http.createServer((req, res) => { res.writeHead(200); res.end('ok'); });
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const { port } = s.address();
  const r = await fetch('http://127.0.0.1:' + port);
  assert.equal(r.status, 200);
  assert.equal(await r.text(), 'ok');
  await new Promise((r) => s.close(r));
});
`);
    if (process.platform === 'linux') {
      assert.equal(supportsLinuxNamespaceSandbox(), true, 'Linux namespace sandbox should detect and bring up loopback');
    }
    const res = await execNamed('npm.test', [], { projectRoot: dir, allowChildProcess: true, timeoutMs: 12000 });
    assert.equal(res.status, 'PASS', `Expected PASS in sandbox, got ${res.status}: ${res.error} ${res.stderrTail}`);
    assert.equal(res.ok, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
