import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { isChatCapableModelId, isToolCallingModelId } from '../src/ai/hub/registry.js';
import { isWeakCodingModel, isNonCodingOrSpecializedModel } from '../src/ai/hub/model-strength.js';
import { AIProviderHub } from '../src/ai/hub/hub.js';
import { PanelMemory, GENERAL_PROJECT_KEY } from '../src/panel/memory.js';
import { PanelService } from '../src/panel/service.js';
import { PanelPlanner } from '../src/panel/planner.js';
import { runInitQualityLoop } from '../src/templates/init-loop.js';

test('non-coding, specialized, weak, and non-tool-calling models are hard-blocked while strong coding models pass', () => {
  const blocked = [
    'mistral-ocr-3-0',
    'mistral-ocr-3',
    'mistral-ocr-latest',
    'voxtral-small-2507',
    'voxtral-mini-realtime-latest',
    'mistral-vibe-cli-latest',
    'mistral-vibe-cli-with-tools',
    'canopylabs/orpheus-v1-english',
    'openai/gpt-oss-safeguard-20b',
    'allam-2-7b',
    'parse-v5.0',
    'tiny-aya-earth',
    'c4ai-aya-vision-32b',
    'command-r7b-12-2024',
    'command-a-vision-07-2025',
    'command-a-reasoning-08-2025',
    'north-mini-code-1.0',
    'agnes-image-2.5-flash',
    'agnes-sys1-1.0',
    'google/gemini-4-neon:batch',
    'thinkingmachines/inkling-2-mini:tee',
    'koboldcpp/Mistral-Small-24B-Instruct-2501-IQ4_XS',
    'gemini-flash-lite-latest',
    'gemini-2.5-flash-lite',
    'gemma-4-12b-it',
    'llama-3.2-3b-instruct',
    'phi-4-mini',
  ];
  for (const id of blocked) {
    assert.equal(isWeakCodingModel(id), true, `expected weak/blocked for coding: ${id}`);
  }

  for (const id of ['mistral-ocr-3-0', 'voxtral-small-2507', 'mistral-vibe-cli-latest', 'parse-v5.0', 'google/gemini-4-neon:batch']) {
    assert.equal(isNonCodingOrSpecializedModel(id), true, `expected specialized non-coding: ${id}`);
    assert.equal(isChatCapableModelId(id), false, `expected non-chat: ${id}`);
    assert.equal(isToolCallingModelId(id), false, `expected non-tool-calling: ${id}`);
  }

  const allowed = [
    'gemini-2.5-pro',
    'gemini-2.5-flash',
    'gemini-3.5-flash',
    'codestral-latest',
    'mistral-large-latest',
    'openai/gpt-oss-120b',
    'deepseek-chat',
    'claude-sonnet-4',
    'qwen3-coder-480b',
  ];
  for (const id of allowed) {
    assert.equal(isWeakCodingModel(id), false, `strong coding model must remain allowed: ${id}`);
    assert.equal(isChatCapableModelId(id), true, `strong model must be chat capable: ${id}`);
    assert.equal(isToolCallingModelId(id), true, `strong model must support tools: ${id}`);
  }
});

test('AIProviderHub.execute continues past HTTP 400 invalid_model and never aborts fallback chain', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-hub-400-'));
  try {
    const storeMap = new Map();
    const db = {
      setting: (k, d) => (storeMap.has(k) ? storeMap.get(k) : d),
      setSetting: (k, v) => { storeMap.set(k, v); },
    };
    const hub = new AIProviderHub({ cfg: { dataDir, ai: {} }, db, log: { info() {}, warn() {} } });
    hub.vault.set('ref-m', 'test-key-123');
    hub.save({
      mode: 'SELECTED',
      routingMode: 'AUTO',
      connections: [{
        id: 'mistral-1',
        provider: 'mistral',
        credentialRef: 'ref-m',
        keys: [{ ref: 'ref-m', label: 'Default', addedAt: new Date().toISOString(), revoked: false, fail401Count: 0 }],
        status: 'VERIFIED',
        healthState: 'HEALTHY',
        models: [
          { id: 'codestral-latest', family: 'mistral', verified: true },
          { id: 'mistral-large-latest', family: 'mistral', verified: true },
        ],
      }],
    });

    const called = [];
    hub.adapter = () => ({
      complete: async ({ model }) => {
        called.push(model);
        if (called.length === 1) {
          throw Object.assign(new Error('HTTP 400 {"object":"error","message":"Invalid model: ' + model + '","type":"invalid_model","code":"1500"}'), { status: 400 });
        }
        return { text: 'OK from backup model', model, provider: 'mistral' };
      },
    });
    const res = await hub.execute({ task: 'AGENT_EDIT', prompt: 'Customize app', requireTools: true });
    assert.equal(called.length, 2, 'must retry next eligible model on invalid_model 400');
    assert.equal(res.text, 'OK from backup model');
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test('_general isolates new-app planning from old app history while preserving cross-project user habits', async () => {
  const memory = new PanelMemory({});
  memory.setUserPreferences({
    enabled: true,
    language: 'Vietnamese',
    explanationTone: 'simple-friendly',
    designPrefs: { style: 'clean-modern' },
  }, { source: 'explicit', confirmed: true });
  memory.appendMessage(GENERAL_PROJECT_KEY, {
    role: 'user',
    content: 'Tạo ứng dụng cửa hàng hoa tươi và quà tặng có giỏ hàng',
  });
  memory.appendMessage(GENERAL_PROJECT_KEY, {
    role: 'assistant',
    content: 'Tôi đã lập bản nháp Plan "Cửa hàng hoa tươi và quà tặng" gồm 4 bước',
  });

  const isolated = memory.buildTokenBudgetedContext(GENERAL_PROJECT_KEY, 'Tạo app quản lý phòng khám nhỏ', { isNewAppTurn: true });
  assert.equal(isolated.recentMessages.length, 0, 'stale _general app messages must NOT leak into new app turns');
  assert.equal(isolated.retrievedMessages.length, 0);
  assert.equal(isolated.openTopics.length, 0);
  assert.equal(isolated.userPreferences?.explanationTone, 'simple-friendly', 'user habits must carry across projects');

  let capturedGoal = '';
  const fakeAi = {
    status: () => ({ configured: true, primary: 'gemini' }),
    isConfigured: () => true,
    complete: async ({ prompt }) => {
      capturedGoal = prompt;
      return { text: JSON.stringify({ title: 'Kế hoạch phòng khám', tasks: [{ id: 't1', title: 'Hồ sơ bệnh nhân & lịch tái khám', displayGoal: 'Xây dựng API hồ sơ bệnh nhân', goal: 'Build patient & appointment API', targets: [{ path: 'src/server.js', create: true }], dependsOn: [], acceptance: ['API lưu bệnh nhân'] }, { id: 't2', title: 'Kiểm tra hoàn chỉnh', displayGoal: 'Chạy kiểm tra', goal: 'Verify app', kind: 'verify', targets: [], dependsOn: ['t1'], acceptance: ['Tests pass'] }] }) };
    },
  };
  const svc = new PanelService({ ai: fakeAi, memory, log: { warn() {}, info() {} } });
  const resp = await svc.handleChat({
    projectKey: GENERAL_PROJECT_KEY,
    message: 'Tạo ứng dụng quản lý phòng khám nhỏ có hồ sơ bệnh nhân và lịch tái khám',
    uiLocale: 'vi',
    makePlan: true,
    context: { confirmNewApp: true },
  });
  assert.equal(resp.status, 200);
  assert.equal(resp.body.ok, true);
  assert.doesNotMatch(capturedGoal, /cửa hàng hoa tươi/i, 'new-app plan prompt must NEVER contain old flower shop request');
  assert.match(capturedGoal, /phòng khám nhỏ/i);
  assert.match(capturedGoal, /USER HABITS/i);
});

test('PanelPlanner includes continuous projectMemory + userHabits and fallbackPlan produces domain-specific tasks', async () => {
  let seenPrompt = '';
  const planner = new PanelPlanner({
    aiComplete: async ({ prompt }) => {
      seenPrompt = prompt;
      throw new Error('offline test');
    },
  });
  const plan = await planner.createPlan({
    brief: { goal: 'Quản lý công việc Kanban kéo thả và nhắc hạn' },
    knownFiles: ['src/server.js', 'public/index.html', 'public/app.js'],
    projectMemory: { purpose: 'Kanban nội bộ nhóm 5 người', decisions: ['Dùng SQLite lưu thẻ công việc'] },
    userHabits: { language: 'Vietnamese', explanationTone: 'simple-friendly' },
    language: 'Vietnamese',
  });
  assert.match(seenPrompt, /PROJECT MEMORY \(CONTINUOUS/);
  assert.match(seenPrompt, /Dùng SQLite lưu thẻ công việc/);
  assert.match(seenPrompt, /USER HABITS \(CROSS-PROJECT/);
  assert.match(seenPrompt, /ANTI-GENERIC PLAN RULE/);
  assert.match(plan.tasks[0].title, /Kanban/i);
  assert.ok(plan.tasks[0].targets.some((t) => t.path === 'src/server.js'));
});

test('runInitQualityLoop stops immediately on round 1 when provider hits AI_RATE_LIMIT', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-init-rl-'));
  try {
    await fs.mkdir(path.join(dir, 'public'), { recursive: true });
    await fs.writeFile(path.join(dir, 'public', 'index.html'), '<html><body>Template</body></html>', 'utf8');
    await fs.writeFile(path.join(dir, '.builder-template.json'), JSON.stringify({ templateId: 'std-productivity-pm', originalTemplateUntouched: true }), 'utf8');
    const project = { id: 'p-rl', slug: 'p-rl', name: 'Kanban' };
    let improveCalls = 0;
    const res = await runInitQualityLoop({
      project,
      projects: { sourceDir: () => dir, get: () => project },
      idea: 'Web Kanban nhắc hạn',
      templateId: 'std-productivity-pm',
      hasAi: true,
      maxRounds: 4,
      improveProject: async () => {
        improveCalls += 1;
        return { outcome: 'NEEDS_ACTION', files: [], brief: 'AI_RATE_LIMIT: mistral/codestral-latest: The provider is temporarily rate-limited.' };
      },
      testAndMaybeFix: async () => ({ status: 'done' }),
    });
    assert.equal(improveCalls, 1, 'must stop on round 1 when AI is rate-limited instead of hammering 3-4 rounds');
    assert.equal(res.ok, false);
    assert.equal(res.customized, false);
    assert.match(String(res.blockedReason || ''), /rate-limited|AI_RATE_LIMIT/i);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
