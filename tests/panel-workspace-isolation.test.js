import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { openDb } from '../src/storage/db.js';
import { PanelService } from '../src/panel/service.js';

test('Panel enforces strict workspace isolation, cross-project mission guard, and archived read-only deleted projects', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-panel-iso-'));
  const db = openDb(dir);
  t.after(async () => {
    db.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  await fs.mkdir(path.join(dir, 'projects', 'app-a'), { recursive: true });
  await fs.mkdir(path.join(dir, 'projects', 'app-b'), { recursive: true });
  await fs.writeFile(path.join(dir, 'projects', 'app-a', 'secret-a.txt'), 'ALPHA_ONLY_SECRET_TOKEN', 'utf8');
  await fs.writeFile(path.join(dir, 'projects', 'app-b', 'main-b.txt'), 'BETA_WORKSPACE_DATA', 'utf8');

  let liveProjects = [
    { id: 'projA', slug: 'app-a', name: 'App Alpha', status: 'ready', version: '0.1.0' },
    { id: 'projB', slug: 'app-b', name: 'App Beta', status: 'ready', version: '0.1.0' },
  ];
  const projects = {
    list: () => liveProjects,
    get: (id) => liveProjects.find((p) => p.id === id) || null,
    sourceDir: (slug) => path.join(dir, 'projects', slug),
    readMetadata: async () => null,
    chatHistory: async () => [],
  };

  const capturedPromptsB = [];
  const ai = {
    status: () => ({ configured: true, primary: 'gemini', hub: { connections: [{ id: 'c1', provider: 'gemini', status: 'VERIFIED', models: ['m1'] }] } }),
    async complete({ system, prompt }) {
      capturedPromptsB.push({ system, prompt });
      return { text: 'Ok response', provider: 'gemini', model: 'm1' };
    },
  };

  const svc = new PanelService({ cfg: { dataDir: dir }, db, ai, projects });

  // Store unique content in Workspace A
  await svc.handleChat({ projectKey: 'projA', message: 'Remember UNIQUE_SECRET_PROJECT_ALPHA_999' });
  capturedPromptsB.length = 0;

  // Chat in Workspace B must NEVER receive ALPHA secret marker in prompt or history
  await svc.handleChat({ projectKey: 'projB', message: 'What is in my current workspace?' });
  const joinedB = capturedPromptsB.map((x) => `${x.system}\n${x.prompt}`).join('\n');
  assert.doesNotMatch(joinedB, /UNIQUE_SECRET_PROJECT_ALPHA_999/);
  assert.doesNotMatch(joinedB, /ALPHA_ONLY_SECRET_TOKEN/);
  assert.match(joinedB, /App Beta/);

  // Mission in projA refuses expectedProjectKey=projB
  const mA = await svc.createMission({
    projectKey: 'projA',
    goal: 'Alpha task',
    tasks: [{ id: 't1', title: 'Alpha 1', goal: 'Do alpha', dependsOn: [] }],
  });
  assert.throws(() => svc.store.getMission(mA.id, { expectedProjectKey: 'projB' }), (e) => e.code === 'WORKSPACE_ISOLATION');

  // When projA is deleted from projects list, workspace transitions to archived preserving history cleanly
  liveProjects = liveProjects.filter((p) => p.id !== 'projA');
  const wsA = svc.memory.getWorkspace('projA');
  assert.equal(wsA.status, 'archived');
  assert.ok(svc.memory.getMessages('projA', 20).length >= 2);
});
