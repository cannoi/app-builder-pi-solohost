import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { openDb } from '../src/storage/db.js';
import { PanelService } from '../src/panel/service.js';

test('PanelService runs bounded Read Tools loop and answers in detected user language', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-panel-svc-'));
  const db = openDb(dir);
  t.after(async () => {
    db.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  const projDir = path.join(dir, 'projects', 'demo-app');
  await fs.mkdir(projDir, { recursive: true });
  await fs.writeFile(path.join(projDir, 'package.json'), JSON.stringify({ name: 'demo-app', version: '1.2.3' }), 'utf8');

  const projects = {
    list: () => [{ id: 'proj_1', slug: 'demo-app', name: 'Demo App', status: 'ready', version: '1.2.3', stack: { runtime: 'node' } }],
    get: (id) => (id === 'proj_1' ? { id: 'proj_1', slug: 'demo-app', name: 'Demo App', idea: 'Track bills', status: 'ready', version: '1.2.3', stack: { runtime: 'node' } } : null),
    sourceDir: (slug) => path.join(dir, 'projects', slug),
    readMetadata: async () => null,
    chatHistory: async () => [],
  };

  let callCount = 0;
  let capturedSystems = [];
  const ai = {
    status: () => ({
      configured: true,
      primary: 'gemini',
      hub: {
        preferredProvider: 'gemini',
        preferredModel: 'gemini-2.5-flash',
        connections: [{ id: 'c1', provider: 'gemini', status: 'VERIFIED', models: [{ id: 'gemini-2.5-flash', verified: true }] }],
      },
    }),
    async complete({ system, prompt, task }) {
      callCount += 1;
      capturedSystems.push(system);
      assert.equal(task, 'PANEL_CHAT');
      if (callCount === 1) {
        return {
          text: JSON.stringify({
            toolCalls: [
              { name: 'tree', args: { projectId: 'proj_1' } },
              { name: 'read_file', args: { projectId: 'proj_1', path: 'package.json' } },
            ],
          }),
          provider: 'gemini',
          model: 'gemini-2.5-flash',
        };
      }
      assert.match(prompt, /demo-app/);
      return {
        text: 'Dự án Demo App đang dùng Node phiên bản 1.2.3.',
        provider: 'gemini',
        model: 'gemini-2.5-flash',
      };
    },
  };

  const svc = new PanelService({ cfg: { dataDir: dir }, db, ai, projects });
  const res = await svc.handleChat({
    projectKey: 'proj_1',
    message: 'Hãy kiểm tra giúp tôi file package.json của app này.',
    uiLocale: 'vi',
  });

  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.equal(callCount, 2);
  assert.equal(res.body.toolTrace.length, 2);
  assert.equal(res.body.toolTrace[0].ok, true);
  assert.match(res.body.reply, /1\.2\.3/);
  assert.match(capturedSystems[0], /Vietnamese/i);
});

test('PanelService caps runaway tool loops at maxToolCalls', async () => {
  let calls = 0;
  const projects = {
    list: () => [],
    get: () => null,
    sourceDir: () => os.tmpdir(),
  };
  const ai = {
    status: () => ({ configured: true, primary: 'gemini', hub: { connections: [{ id: 'c1', provider: 'gemini', status: 'VERIFIED', models: ['m1'] }] } }),
    async complete() {
      calls += 1;
      return {
        text: JSON.stringify({ toolCalls: [{ name: 'list_projects', args: {} }] }),
        provider: 'gemini',
        model: 'm1',
      };
    },
  };
  const svc = new PanelService({ ai, projects, maxToolCalls: 2 });
  const res = await svc.handleChat({ message: 'List everything repeatedly please' });
  assert.equal(res.status, 200);
  assert.equal(calls, 3); // initial call + 2 bounded tool iterations
  assert.equal(res.body.toolTrace.length, 2);
});

test('PanelService turns acceptance of an AI proposal into a Builder mission using the conversation context', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-panel-accepted-plan-'));
  const db = openDb(dir);
  t.after(async () => {
    db.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  const proposal = 'Tôi đề xuất phương án: cải thiện giao diện báo cáo hiện tại, giữ nguyên API và bổ sung kiểm thử.';
  let chatCalls = 0;
  let planningPrompt = '';
  const ai = {
    status: () => ({ configured: true, primary: 'gemini', hub: { connections: [] } }),
    async complete({ task, prompt }) {
      if (task === 'PANEL_CHAT') {
        chatCalls += 1;
        return { text: proposal, provider: 'gemini', model: 'test-model' };
      }
      assert.equal(task, 'PANEL_PLANNING');
      planningPrompt = prompt;
      return {
        json: {
          title: 'Nâng cấp trang báo cáo',
          tasks: [{
            id: 'reports-ui',
            title: 'Cải thiện giao diện báo cáo',
            goal: 'Improve the existing reports UI while preserving its API.',
            scope: { allowedPaths: ['public/**'], forbiddenPaths: [] },
            dependsOn: [],
            acceptance: ['Reports UI renders correctly'],
            risk: 'low',
          }],
        },
        provider: 'gemini',
        model: 'test-model',
      };
    },
  };
  const svc = new PanelService({ cfg: { dataDir: dir }, db, ai });

  const first = await svc.handleChat({
    projectKey: 'reports-project',
    message: 'Tôi muốn nâng cấp trang báo cáo hiện tại.',
    uiLocale: 'vi',
  });
  assert.equal(first.status, 200);
  assert.equal(chatCalls, 1);

  const accepted = await svc.handleChat({
    projectKey: 'reports-project',
    message: 'Đồng ý, triển khai theo phương án này.',
    uiLocale: 'vi',
  });
  assert.equal(accepted.status, 200);
  assert.ok(accepted.body.mission);
  assert.equal(accepted.body.mission.projectId, 'reports-project');
  assert.match(accepted.body.mission.goal, /trang báo cáo/);
  assert.ok(accepted.body.mission.tasks.some((task) => task.spec?.kind === 'verify'));
  assert.match(accepted.body.reply, /chuyển phương án bạn chấp nhận thành Plan/i);
  assert.match(planningPrompt, /giữ nguyên API/);
  assert.equal(chatCalls, 1);
});
