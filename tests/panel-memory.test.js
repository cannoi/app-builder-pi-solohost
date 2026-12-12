import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { openDb } from '../src/storage/db.js';
import { PanelMemory, GENERAL_PROJECT_KEY } from '../src/panel/memory.js';

test('PanelMemory persists profile, workspaces, rolling compaction, _general attach, and clear confirmation gate', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-panel-mem-'));
  const db = openDb(dir);
  t.after(async () => {
    db.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  let createdProject = null;
  const projects = {
    list: () => (createdProject ? [createdProject] : []),
    get: (id) => (createdProject && createdProject.id === id ? createdProject : null),
    sourceDir: (slug) => path.join(dir, 'projects', slug),
    readMetadata: async () => null,
  };

  const mem = new PanelMemory({ db, cfg: { dataDir: dir }, projects });
  mem.updateProfile({ language: 'Vietnamese', techLevel: 'simple' });
  assert.equal(mem.getProfile().language, 'Vietnamese');

  // Append > 22 messages into _general to verify automatic compaction
  for (let i = 1; i <= 25; i++) {
    mem.appendMessage(GENERAL_PROJECT_KEY, { role: i % 2 ? 'user' : 'assistant', content: `General message #${i}` });
  }
  const recentGen = mem.getMessages(GENERAL_PROJECT_KEY, 60);
  assert.equal(recentGen.length, 14);
  assert.equal(mem.getTotalMessageCount(GENERAL_PROJECT_KEY), 25);
  assert.ok(mem.getWorkspace(GENERAL_PROJECT_KEY).rollingSummary.includes('General message #1'));

  // Attach _general workspace when a new project is created
  createdProject = { id: 'p_shop', slug: 'shop-app', name: 'Shop App', status: 'ready' };
  const attached = await mem.attachGeneralToProject(createdProject);
  assert.equal(attached.projectKey, 'p_shop');
  assert.equal(attached.projectName, 'Shop App');
  assert.equal(mem.getMessages('p_shop', 60).length, 14);
  assert.equal(mem.getTotalMessageCount('p_shop'), 25);
  assert.equal(mem.getMessages(GENERAL_PROJECT_KEY, 60).length, 0);
  assert.equal(mem.getTotalMessageCount(GENERAL_PROJECT_KEY), 0);

  // Clear without confirm must fail with CONFIRM_REQUIRED
  await assert.rejects(() => mem.clearWorkspace('p_shop', { confirm: false }), (err) => err.code === 'CONFIRM_REQUIRED');
  assert.equal(mem.getMessages('p_shop', 60).length, 14);

  // Clear with confirm:true wipes workspace history
  await mem.clearWorkspace('p_shop', { confirm: true });
  assert.equal(mem.getMessages('p_shop', 60).length, 0);
});
