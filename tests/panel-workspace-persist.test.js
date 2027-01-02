import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { openDb } from '../src/storage/db.js';
import { PanelService } from '../src/panel/service.js';

test('Panel workspace drafts, messages, model selections, scrollTop/tab uiState, and badges survive reload', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-panel-persist-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  const projects = {
    list: () => [{ id: 'p_keep', slug: 'keep-app', name: 'Keep App', status: 'ready' }],
    get: (id) => (id === 'p_keep' ? { id: 'p_keep', slug: 'keep-app', name: 'Keep App', status: 'ready' } : null),
    sourceDir: (slug) => path.join(dir, slug),
    readMetadata: async () => null,
  };

  // Boot 1
  const db1 = openDb(dir);
  const svc1 = new PanelService({ cfg: { dataDir: dir }, db: db1, projects });
  svc1.memory.updateGlobalSettings({ activeProjectKey: 'p_keep' });
  svc1.memory.updateWorkspace('p_keep', {
    draft: 'Unfinished draft text for checkout screen',
    modelMode: 'specific',
    modelRef: 'gemini:gemini-2.5-pro',
    fallbackAuto: false,
    uiState: { activeTab: 'plan', scrollTop: 342 },
    badges: { running: false, needsDecision: true, unread: 2 },
  });
  svc1.memory.appendMessage('p_keep', { role: 'user', content: 'Saved persistent user turn' });
  svc1.memory.appendMessage('p_keep', { role: 'assistant', content: 'Saved persistent assistant turn', provider: 'gemini', model: 'gemini-2.5-pro' });
  db1.close();

  // Boot 2 (simulated F5 + fresh SQLite connection)
  const db2 = openDb(dir);
  const svc2 = new PanelService({ cfg: { dataDir: dir }, db: db2, projects });
  const settings = svc2.memory.getGlobalSettings();
  const ws = svc2.memory.getWorkspace('p_keep');
  const msgs = svc2.memory.getMessages('p_keep', 20);

  assert.equal(settings.activeProjectKey, 'p_keep');
  assert.equal(ws.draft, 'Unfinished draft text for checkout screen');
  assert.equal(ws.modelMode, 'specific');
  assert.equal(ws.modelRef, 'gemini:gemini-2.5-pro');
  assert.equal(ws.fallbackAuto, false);
  assert.equal(ws.uiState.activeTab, 'plan');
  assert.equal(ws.uiState.scrollTop, 342);
  assert.equal(ws.badges.needsDecision, true);
  assert.equal(ws.badges.unread, 2);
  assert.equal(msgs.length, 2);
  assert.equal(msgs[1].content, 'Saved persistent assistant turn');
  db2.close();
});
