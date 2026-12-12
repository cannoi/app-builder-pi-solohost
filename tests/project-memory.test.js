import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../src/storage/db.js';
import { PanelMemory, formatProjectMemoryMarkdown } from '../src/panel/memory.js';
import { createProjectZip } from '../src/projects/exporter.js';
import { importZipBuffer } from '../src/projects/importer.js';

test('Tier-2 Project Memory syncs metadata JSON + Markdown, redacts secrets, and survives ZIP export/import round-trip', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-proj-mem-'));
  const db = openDb(dir);
  t.after(async () => {
    db.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  const slug = 'budget-tracker';
  const sourceDir = path.join(dir, 'projects', slug, 'source');
  const metaDir = path.join(dir, 'projects', slug, 'metadata');
  await fs.mkdir(sourceDir, { recursive: true });
  await fs.mkdir(metaDir, { recursive: true });
  await fs.writeFile(path.join(sourceDir, 'package.json'), JSON.stringify({ name: slug, version: '1.0.0' }), 'utf8');
  await fs.writeFile(path.join(sourceDir, 'server.js'), 'console.log("ok");\n', 'utf8');

  const proj = { id: 'p_budget', slug, name: 'Budget Tracker', status: 'ready' };
  const projects = {
    list: () => [proj],
    get: (id) => (id === 'p_budget' ? proj : null),
    sourceDir: (s) => path.join(dir, 'projects', s, 'source'),
    projectDir: (p) => path.join(dir, 'projects', typeof p === 'string' ? p : p.slug),
    metadataDir: (s) => path.join(dir, 'projects', s, 'metadata'),
    async readMetadata(p, name, fb = null) {
      try { return JSON.parse(await fs.readFile(path.join(this.projectDir(p), 'metadata', name), 'utf8')); } catch { return fb; }
    },
    async saveMetadata(p, name, data) {
      const m = path.join(this.projectDir(p), 'metadata');
      await fs.mkdir(m, { recursive: true });
      await fs.writeFile(path.join(m, name), typeof data === 'string' ? data : JSON.stringify(data, null, 2), 'utf8');
    },
  };

  const memory = new PanelMemory({ db, cfg: { dataDir: dir }, projects });
  await memory.addProjectDecision('p_budget', {
    decision: 'Store budgets in SQLite instead of token AIzaSyFakeLeakKey9876543210abcdef',
    reason: 'Local zero-config persistence',
  });
  await memory.syncFromMissionCompletion('p_budget', {
    mission: {
      id: 'mis_1',
      title: 'Expense chart workflow',
      goal: 'Track monthly expenses',
      planSpec: { requirementsMatrix: [{ id: 'REQ-1', requirement: 'Monthly chart' }] },
    },
    filesChanged: ['server.js'],
    acceptance: { status: 'PASS', reportText: 'All checks pass' },
  });
  await memory.flushProjectMemory();

  const savedJson = await projects.readMetadata(proj, 'project-memory.json', null);
  assert.ok(savedJson);
  assert.ok(savedJson.changeHistory.length >= 1);
  assert.doesNotMatch(JSON.stringify(savedJson), /AIzaSyFakeLeakKey/);

  const savedMd = await fs.readFile(path.join(metaDir, 'project-memory.md'), 'utf8');
  assert.match(savedMd, /# Project Memory/);
  assert.match(savedMd, /Store budgets in SQLite/);
  assert.doesNotMatch(savedMd, /AIzaSyFakeLeakKey/);

  // Export ZIP includes redacted project-memory files without leaking .env or secrets
  await fs.writeFile(path.join(sourceDir, '.env'), 'SECRET_KEY=must_never_export\n', 'utf8');
  const exportOut = path.join(dir, 'exports');
  const exported = await createProjectZip({ sourceDir, outputDir: exportOut, slug });
  assert.ok(exported.path && exported.bytes > 0);

  const zipBuf = await fs.readFile(exported.path);
  const restoredSource = path.join(dir, 'restored', 'source');
  await importZipBuffer(zipBuf, restoredSource, { replace: true });
  const restoredJsonRaw = await fs.readFile(path.join(restoredSource, '.solohost', 'project-memory.json'), 'utf8');
  const restoredMdRaw = await fs.readFile(path.join(restoredSource, '.solohost', 'project-memory.md'), 'utf8');
  assert.match(restoredJsonRaw, /Store budgets in SQLite/);
  assert.doesNotMatch(restoredMdRaw, /AIzaSyFakeLeakKey/);
  await assert.rejects(fs.access(path.join(restoredSource, '.env')));

  const formatted = formatProjectMemoryMarkdown(savedJson, 'Budget Tracker');
  assert.match(formatted, /## Decisions/);
});
