import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isExcluded, expectedFiles, mustKeep, compare } from '../scripts/release-check.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

test('only ROOT runtime folders are excluded: nested src/projects and src/ai/providers are never dropped', () => {
  for (const keep of ['src/projects/manager.js', 'src/projects/naming.js', 'src/ai/providers/x.js', 'templates/std-erp-admin/data/seed.json', 'tests/fixtures/projects/a.json', '.env.example', 'Dockerfile']) {
    assert.equal(isExcluded(keep), false, keep);
  }
  for (const drop of ['projects/a/source/x.js', 'data/ai-provider-hub.key', 'data/ai-provider-hub.credentials.json', 'node_modules/x/index.js', '.env', '.env.local', '.sandbox-auth/worker-token', 'public/downloads/old.zip', 'app.log', '.DS_Store']) {
    assert.equal(isExcluded(drop), true, drop);
  }
});

test('.gitignore and .dockerignore never match a nested src/projects folder', () => {
  for (const f of ['.gitignore', '.dockerignore']) {
    for (const line of read(f).split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'))) {
      if (/^\/?(projects|data|workspace|artifacts)\/?$/.test(line.replace(/^\*\*\//, ''))) {
        assert.ok(line.startsWith('/') || f === '.dockerignore', `${f}: "${line}" must be anchored to the root (/${line})`);
      }
      assert.ok(!/^\*\*\/projects/.test(line), `${f}: ${line}`);
    }
  }
  assert.ok(fs.existsSync(path.join(ROOT, 'src/projects/manager.js')));
  assert.ok(read('.gitignore').includes('.sandbox-auth/'));
  assert.ok(read('.dockerignore').includes('.sandbox-auth'));
});

test('release tree keeps every Dockerfile, src folder and template (guards against zip tools dropping files)', () => {
  assert.ok(fs.existsSync(path.join(ROOT, 'Dockerfile')), 'root Dockerfile missing');
  assert.ok(fs.existsSync(path.join(ROOT, 'docker/Dockerfile.builder')), 'backup docker/Dockerfile.builder missing');
  const pkg = JSON.parse(read('package.json'));
  assert.equal(pkg.scripts['check:chromium'], 'node scripts/check-chromium.mjs');

  const candidateDirs = [];
  for (const entry of fs.readdirSync(path.join(ROOT, 'templates'), { withFileTypes: true }).filter((e) => e.isDirectory())) {
    if (entry.name === 'domains') {
      for (const dom of fs.readdirSync(path.join(ROOT, 'templates/domains'), { withFileTypes: true }).filter((e) => e.isDirectory())) {
        candidateDirs.push(`templates/domains/${dom.name}`);
      }
    } else {
      candidateDirs.push(`templates/${entry.name}`);
    }
  }
  const missing = candidateDirs
    .filter((dir) => fs.existsSync(path.join(ROOT, dir, 'package.json')))
    .map((dir) => `${dir}/Dockerfile`)
    .filter((p) => !fs.existsSync(path.join(ROOT, p)));
  assert.deepEqual(missing, [], 'templates without Dockerfile');
  const keep = mustKeep(ROOT);
  for (const k of keep) assert.ok(fs.existsSync(path.join(ROOT, k)), `must-keep missing: ${k}`);
  assert.ok(expectedFiles(ROOT).some((f) => f.startsWith('src/projects/')));
});

test('zip comparison catches a dropped Dockerfile, a leaked key and a dropped src/projects file', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rel-'));
  const mk = (rel, body = 'x') => { const p = path.join(tmp, 'src-tree', rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, body); };
  for (const f of ['package.json', 'Dockerfile', 'docker-entrypoint.sh', 'docker-compose.yml', 'src/server.js', 'src/projects/manager.js', 'src/ai/providers/a.js', 'templates/t1/Dockerfile', 'templates/t1/package.json', 'projects/user/x.js', 'data/ai-provider-hub.key']) mk(f);
  const tree = path.join(tmp, 'src-tree');
  try { execFileSync('zip', ['-v'], { stdio: 'ignore' }); } catch { return; /* zip tool not available */ }
  const good = path.join(tmp, 'good.zip');
  execFileSync('zip', ['-qr', good, '.', '-x', 'projects/*', 'data/*'], { cwd: tree });
  const ok = compare(tree, good);
  assert.deepEqual([ok.missing, ok.forbidden, ok.keepMissing], [[], [], []]);
  const bad = path.join(tmp, 'bad.zip');
  execFileSync('zip', ['-qr', bad, '.', '-x', 'Dockerfile', 'templates/*/Dockerfile', 'src/projects/*'], { cwd: tree });
  const r = compare(tree, bad);
  assert.ok(r.missing.includes('Dockerfile') && r.missing.includes('src/projects/manager.js'));
  assert.ok(r.forbidden.includes('data/ai-provider-hub.key'), 'leaked key must be flagged');
  assert.ok(r.keepMissing.length >= 2);
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('Chromium is enabled by default: Dockerfile, entrypoint self-test, compose files', () => {
  const dockerfile = read('Dockerfile');
  assert.match(dockerfile, /tini unzip git chromium/);
  assert.match(dockerfile, /chromium --version/);
  assert.match(dockerfile, /font-noto-arabic font-noto-devanagari/);
  assert.match(dockerfile, /PLAYWRIGHT_CHROMIUM_EXECUTABLE=\/usr\/bin\/chromium/);
  assert.match(read('docker-entrypoint.sh'), /Chromium launch test PASSED/);
  for (const f of ['docker-compose.yml', 'SOLOHOST-docker-compose.yml', 'solohost/docker-compose.yml']) {
    const t = read(f);
    assert.match(t, /ENGINEERING_TOOLKIT: "on"/, f);
    assert.match(t, /shm_size: "512m"/, f);
    assert.match(t, /PLAYWRIGHT_CHROMIUM_EXECUTABLE: "\/usr\/bin\/chromium"/, f);
  }
});
