import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { openDb } from '../src/storage/db.js';
import { getProjectIndex } from '../src/services/project-index.js';
import { writeGeneratedFiles } from '../src/projects/generator.js';
import { PanelMemory } from '../src/panel/memory.js';
import { PanelReadTools } from '../src/panel/tools.js';
import { PanelService } from '../src/panel/service.js';
import { syncPanelBuilderContext } from '../src/panel/realtime-sync.js';
import { restoreUptc } from '../src/agent/uptc.js';

function makeProjectsStore(rootDir, project) {
  const sourceBase = path.join(rootDir, 'projects');
  const metaBase = path.join(rootDir, 'project-meta');
  return {
    list: () => [project],
    get: (id) => (id === project.id || id === project.slug ? project : null),
    sourceDir: (slug) => path.join(sourceBase, slug || project.slug),
    projectDir: (p) => path.join(metaBase, p?.slug || project.slug),
    readMetadata: async (p, file, fallback = null) => {
      try {
        return JSON.parse(await fs.readFile(path.join(metaBase, p.slug, 'metadata', file), 'utf8'));
      } catch {
        return fallback;
      }
    },
    saveMetadata: async (p, file, value) => {
      const dir = path.join(metaBase, p.slug, 'metadata');
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, file), JSON.stringify(value, null, 2), 'utf8');
    },
    chatHistory: async () => [],
  };
}

test('Real-time sync: writeGeneratedFiles invalidates index, syncPanelBuilderContext updates UPTC + digest + uiState, and PanelService.handleChat detects live sourceHash drift', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-rtsync-'));
  const db = openDb(dir);
  t.after(async () => {
    db.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  const project = {
    id: 'proj_rtsync',
    slug: 'rt-sync-app',
    name: 'SyncNotes',
    idea: 'Build a collaborative notes app with SQLite',
    status: 'ready',
    version: '1.0.0',
    stack: { runtime: 'node' },
  };
  const projects = makeProjectsStore(dir, project);
  const srcDir = projects.sourceDir(project.slug);
  await fs.mkdir(path.join(srcDir, 'public'), { recursive: true });
  await fs.writeFile(path.join(srcDir, 'package.json'), JSON.stringify({ name: 'sync-notes', version: '1.0.0', type: 'module', scripts: { start: 'node server.js' } }), 'utf8');
  await fs.writeFile(path.join(srcDir, 'server.js'), `
    import express from 'express';
    import { DatabaseSync } from 'node:sqlite';
    const app = express();
    app.use(express.json());
    const db = new DatabaseSync('./data/app.db');
    db.exec('CREATE TABLE IF NOT EXISTS notes (id INTEGER PRIMARY KEY, text TEXT)');
    app.get('/health', (_q, s) => s.json({ ok: true }));
    app.get('/api/notes', (_q, s) => s.json({ items: db.prepare('SELECT * FROM notes').all() }));
    app.post('/api/notes', (q, s) => {
      db.prepare('INSERT INTO notes (text) VALUES (?)').run(String(q.body?.text || 'hi'));
      s.status(201).json({ ok: true });
    });
    app.listen(process.env.PORT || 8080);
  `, 'utf8');
  await fs.writeFile(path.join(srcDir, 'public', 'index.html'), `
    <!doctype html><html><body>
      <form id="note-form"><input id="text" /><button type="submit">Save</button></form>
      <script>
        document.getElementById('note-form').addEventListener('submit', async (e) => {
          e.preventDefault();
          await fetch('/api/notes', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: document.getElementById('text').value }) });
        });
      </script>
    </body></html>
  `, 'utf8');

  const idxBefore = await getProjectIndex(srcDir);
  const memory = new PanelMemory({ db, projects });
  await memory.refreshDigest(project.id, { force: true, background: false });
  const wsBefore = memory.getWorkspace(project.id);
  assert.equal(wsBefore.digest.sourceHash, idxBefore.sourceHash);

  // Builder writes a new file outside Panel -> index cache must invalidate immediately
  await writeGeneratedFiles(srcDir, [
    {
      path: 'src/routes-health.js',
      content: 'export const VERSION_TAG = "live-sync-v2";\n',
    },
  ]);

  const idxAfterWrite = await getProjectIndex(srcDir);
  assert.notEqual(idxAfterWrite.sourceHash, idxBefore.sourceHash, 'writeGeneratedFiles must invalidate cached project index');
  assert.ok(idxAfterWrite.files.some((f) => f.path === 'src/routes-health.js'));

  // syncPanelBuilderContext updates digest, uiState.lastBuilderSync, and UPTC metadata synchronously
  const syncRes = await syncPanelBuilderContext({
    project,
    projects,
    memory,
    sourceDir: srcDir,
    filesChanged: ['src/routes-health.js'],
    summary: 'Added routes-health helper',
    status: 'passed',
    action: 'builder_patch',
  });
  assert.equal(syncRes.ok, true);
  assert.equal(syncRes.sourceHash, idxAfterWrite.sourceHash);
  assert.equal(syncRes.compactContract?.ok, true);
  assert.equal(syncRes.compactContract?.persistenceType, 'sqlite');

  const wsSynced = memory.getWorkspace(project.id);
  assert.equal(wsSynced.digest.sourceHash, idxAfterWrite.sourceHash);
  assert.equal(wsSynced.uiState.lastBuilderSync.action, 'builder_patch');
  assert.deepEqual(wsSynced.uiState.lastBuilderSync.filesChanged, ['src/routes-health.js']);
  const uptc = await restoreUptc(projects, project);
  assert.equal(uptc?.sourceHashAfter, idxAfterWrite.sourceHash);

  // Now simulate external disk edit WITHOUT calling syncPanelBuilderContext -> PanelReadTools (force) + handleChat must detect drift!
  await fs.writeFile(path.join(srcDir, 'src', 'live-drift.js'), 'export const DRIFT_TOKEN = "fresh_from_disk_sync";\n', 'utf8');

  const tools = new PanelReadTools({ projects, memory, db });
  const searchForced = await tools.run('search_code', { projectId: project.id, query: 'fresh_from_disk_sync', force: true }, { boundProjectKey: project.id });
  assert.equal(searchForced.matches.some((m) => m.path === 'src/live-drift.js'), true);

  const contractTool = await tools.run('check_backend_contract', { projectId: project.id }, { boundProjectKey: project.id });
  assert.equal(contractTool.ok, true);
  assert.equal(contractTool.metrics.persistenceType, 'sqlite');

  const capturedPrompts = [];
  const fakeAi = {
    status: () => ({ configured: true, primary: 'gemini', providers: ['gemini'] }),
    complete: async ({ prompt }) => {
      capturedPrompts.push(prompt);
      return { text: 'Checked live workspace successfully.', provider: 'gemini', model: 'gemini-2.5-flash' };
    },
  };
  const service = new PanelService({ ai: fakeAi, db, projects, memory, tools });
  const chatRes = await service.handleChat({
    projectKey: project.id,
    message: 'Why is the latest file in src/ live-drift.js?',
    uiLocale: 'en',
  });
  assert.equal(chatRes.status, 200);
  const wsAfterChat = memory.getWorkspace(project.id);
  const liveIdxFinal = await getProjectIndex(srcDir, { force: true });
  assert.equal(wsAfterChat.digest.sourceHash, liveIdxFinal.sourceHash, 'handleChat must refresh drifted digest synchronously before answering');
  assert.equal(wsAfterChat.digest.stale, false);
  assert.ok(capturedPrompts.some((p) => p.includes('live-drift.js')), 'refreshed digest in prompt must reflect the newly written file');
});
