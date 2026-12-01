import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { NativePreview, resolveSpawnCommand } from '../src/runtime/native-preview.js';

test('Windows npm and npx commands resolve to the installed Node CLI scripts', () => {
  const resolved = resolveSpawnCommand('npm', ['--version'], {
    platform: 'win32',
    execPath: process.execPath,
    npmExecPath: process.env.npm_execpath || '',
  });
  assert.equal(resolved.bin, process.execPath);
  assert.match(resolved.args[0], /npm-cli\.js$/i);
  assert.match(execFileSync(resolved.bin, resolved.args, { encoding: 'utf8' }), /^\d+\.\d+\.\d+/);

  const npx = resolveSpawnCommand('npx', ['--version'], {
    platform: 'win32',
    execPath: process.execPath,
    npmExecPath: process.env.npm_execpath || '',
  });
  assert.equal(npx.bin, process.execPath);
  assert.match(npx.args[0], /npx-cli\.js$/i);
});

test('Native Preview can launch a Node app through npm on Windows', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-preview-npm-'));
  const projectSlug = `preview-npm-${process.pid}`;
  const preview = new NativePreview({
    cfg: { preview: { requireBrowserTest: false, requireInternet: false } },
  });
  t.after(async () => {
    await preview.stop({ projectSlug });
    await fs.rm(dir, { recursive: true, force: true });
  });

  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({
    name: 'preview-npm-check',
    version: '1.0.0',
    scripts: { start: 'node server.js' },
  }));
  await fs.writeFile(path.join(dir, 'server.js'), [
    "const http = require('node:http');",
    "http.createServer((_req, res) => res.end('ready')).listen(Number(process.env.PORT), process.env.HOST);",
  ].join('\n'));

  const result = await preview.run({
    sourcePath: dir,
    projectSlug,
    timeout: 20,
    keepRunning: false,
    skipInternetProbe: true,
  });
  assert.equal(result.status, 'passed', JSON.stringify(result));
  assert.equal(result.health, true);
});
