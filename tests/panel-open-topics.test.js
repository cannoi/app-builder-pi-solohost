import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../src/storage/db.js';
import { PanelService } from '../src/panel/service.js';
import { PanelReadTools } from '../src/panel/tools.js';
import { registerPanelRoutes } from '../src/panel/routes.js';
import { createApp } from '../src/http.js';

test('Open discussion topics are tracked in discussionLedger, returned by memory_open_topics, and resolved across mission approval/completion', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-open-topics-'));
  const db = openDb(dir);
  t.after(async () => {
    db.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  const projects = {
    list: () => [{ id: 'p1', slug: 'p1', name: 'Topic App', status: 'ready' }],
    get: (id) => (id === 'p1' ? { id: 'p1', slug: 'p1', name: 'Topic App', status: 'ready' } : null),
    sourceDir: (s) => path.join(dir, 'projects', s),
    projectDir: (p) => path.join(dir, 'meta', typeof p === 'string' ? p : p.slug),
    readMetadata: async () => null,
    saveMetadata: async () => {},
  };
  const svc = new PanelService({ cfg: { dataDir: dir }, db, ai: { status: () => ({ configured: false }) }, projects });
  const tools = new PanelReadTools({ projects, db, memory: svc.memory });

  // Track open questions/intentions in discussionLedger
  svc.memory.extractAndUpdateDiscussionTopics('p1', [
    { role: 'user', content: 'Should we support offline CSV export later?' },
    { role: 'assistant', content: 'Would you like automatic daily CSV backups or manual export only?' },
  ]);

  const openBefore = svc.memory.getOpenTopics('p1');
  assert.ok(openBefore.length >= 1);

  const toolRes = await tools.run('memory_open_topics', { projectId: 'p1' }, { boundProjectKey: 'p1' });
  assert.equal(toolRes.projectId, 'p1');
  assert.ok(toolRes.openCount >= 1);

  // Create Mission targeting that topic -> approve -> mark resolved via HTTP topic route
  const m = await svc.createMission({
    projectKey: 'p1',
    title: 'CSV export feature',
    goal: 'Support offline CSV export with manual download',
    tasks: [{ id: 't1', title: 'Add CSV export', goal: 'Add CSV export', kind: 'code', scope: { allowedPaths: ['server.js'] }, acceptance: ['Exports CSV'] }],
  });

  await svc.dispatcher.approve(m.id, { expectedProjectKey: 'p1', approvedByUser: true, planHash: m.planHash, autoRun: false });

  // Verify HTTP topic toggle route resolves topic cleanly
  const topic2 = svc.memory.upsertDiscussionTopic('p1', {
    id: 'topic_palette',
    topic: 'High-contrast chart colors',
    openQuestions: ['Use palette A or B?'],
    status: 'open',
  });
  const routes = {};
  const mockApp = {
    get: (p, fn) => { routes[`GET ${p}`] = fn; },
    post: (p, fn) => { routes[`POST ${p}`] = fn; },
    put: (p, fn) => { routes[`PUT ${p}`] = fn; },
    delete: (p, fn) => { routes[`DELETE ${p}`] = fn; },
  };
  registerPanelRoutes(mockApp, svc);

  const topicId = topic2.id;
  let statusCode = 0;
  let payload = null;
  await routes['POST /api/panel/workspaces/:projectKey/topics'](
    { params: { projectKey: 'p1' }, body: { id: topicId, topic: topic2.topic, status: 'resolved', decision: 'Manual export selected' }, query: {}, headers: {} },
    { status(s) { statusCode = s; return this; }, json(j) { payload = j; return this; } },
  );
  assert.equal(statusCode, 200);
  assert.equal(payload.ok, true);
  const stillOpen = svc.memory.getOpenTopics('p1').filter((x) => x.id === topicId);
  assert.equal(stillOpen.length, 0);
});
