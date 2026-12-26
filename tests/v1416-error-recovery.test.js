import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { AIProviderHub } from '../src/ai/hub/hub.js';
import { runAgentCreate } from '../src/agent/agent-create.js';

test('public/i18n.js resolves nested friendlyError keys in en and vi', async () => {
  const i18nSrc = await fs.readFile(path.resolve('public/i18n.js'), 'utf8');
  const enJson = JSON.parse(await fs.readFile(path.resolve('public/locales/en.json'), 'utf8'));
  const viJson = JSON.parse(await fs.readFile(path.resolve('public/locales/vi.json'), 'utf8'));

  assert.match(i18nSrc, /function lookupKey\(table, key\)/);
  assert.match(i18nSrc, /lookupKey\(dict\[locale\], key\) \?\? lookupKey\(dict\.en, key\) \?\? key/);

  // Verify flat dotted keys exist in both locale files (matching i18n-key-parity contract).
  for (const [name, dict] of [['en', enJson], ['vi', viJson]]) {
    for (const leaf of ['title', 'fix', 'retry', 'enterKey']) {
      const flatKey = `friendlyError.${leaf}`;
      assert.equal(typeof dict[flatKey], 'string', `${name}.${flatKey} must be string`);
      assert.ok(dict[flatKey].length > 0, `${name}.${flatKey} must be non-empty`);
      assert.notEqual(dict[flatKey], flatKey);
    }
  }

  // Execute lookupKey directly from source to verify BOTH flat and nested dot resolution.
  const match = i18nSrc.match(/function lookupKey\(table, key\) \{[\s\S]*?\n  \}/);
  assert.ok(match, 'lookupKey function should exist');
  const ctx = {};
  vm.runInNewContext(`${match[0]}\nthis.lookupKey = lookupKey;`, ctx);
  assert.equal(ctx.lookupKey(viJson, 'friendlyError.title'), viJson['friendlyError.title']);
  assert.equal(ctx.lookupKey(viJson, 'friendlyError.fix'), viJson['friendlyError.fix']);
  assert.equal(ctx.lookupKey(enJson, 'friendlyError.retry'), enJson['friendlyError.retry']);
  assert.equal(ctx.lookupKey(enJson, 'friendlyError.enterKey'), enJson['friendlyError.enterKey']);
  const nestedSample = { friendlyError: { title: 'Nested Title', fix: 'Nested Fix' } };
  assert.equal(ctx.lookupKey(nestedSample, 'friendlyError.title'), 'Nested Title');
  assert.equal(ctx.lookupKey(nestedSample, 'friendlyError.missingLeaf'), undefined);
  assert.equal(ctx.lookupKey(enJson, 'friendlyError.missingLeaf'), undefined);
});

test('public/app.js uiT uses fallback, humanizeBuildError translates real errors, and action buttons prevent loops', async () => {
  const appSrc = await fs.readFile(path.resolve('public/app.js'), 'utf8');

  // uiT fallback guard when pafI18n.t returns the literal key
  assert.match(appSrc, /if \(val && val !== key\) return val;/);
  assert.match(appSrc, /return fallback \|\| key;/);

  // Extract and run humanizeBuildError
  const fnMatch = appSrc.match(/function humanizeBuildError\(raw, isVi = false\) \{[\s\S]*?\n\}/);
  assert.ok(fnMatch, 'humanizeBuildError should exist');
  const ctx = {};
  vm.runInNewContext(`${fnMatch[0]}\nthis.humanizeBuildError = humanizeBuildError;`, ctx);

  const viShell = ctx.humanizeBuildError('Product checklist passed (score 100/100, min 60). AI was configured but planning/code fell back to a minimal shell', true);
  assert.match(viShell, /Sửa giúp tôi/);
  assert.doesNotMatch(viShell, /friendlyError\./i);

  const viNoTool = ctx.humanizeBuildError('Agent code generation failed (no fallback pipeline): The AI model replied with text instead of calling build tools.', true);
  assert.match(viNoTool, /trả lời bằng chữ/);
  assert.doesNotMatch(viNoTool, /no fallback pipeline/i);

  const en429 = ctx.humanizeBuildError('HTTP 429 quota exceeded', false);
  assert.match(en429, /rate limit|quota/i);

  const viTimeout = ctx.humanizeBuildError('Request timed out after 30s', true);
  assert.match(viTimeout, /quá chậm|Thử lại/);

  const en401 = ctx.humanizeBuildError('HTTP 401 invalid api key', false);
  assert.match(en401, /invalid|Enter key/i);

  // Verify non-looping button wiring (disable on click, /resume & /fix, Settings, no location.reload in card actions)
  assert.match(appSrc, /const isToolOrShellErr = \/replied with text\|no_tool_call\|minimal shell\|product_too_thin\|product checklist\/i\.test\(rawErr\);/);
  assert.match(appSrc, /btn\.disabled = true;/);
  assert.match(appSrc, /\/api\/projects\/\$\{state\.projectId\}\/resume/);
  assert.match(appSrc, /\/api\/projects\/\$\{state\.projectId\}\/fix/);
  assert.match(appSrc, /state\.lastFailedPlan/);
  assert.match(appSrc, /triggerFixOrResume\('fix', ev\?\.currentTarget\)/);
  assert.match(appSrc, /triggerFixOrResume\('retry', ev\?\.currentTarget\)/);
  assert.match(appSrc, /\$\('settings'\)\?\.removeAttribute\('hidden'\)/);
});

test('public/index.html bumps cache-bust query strings for i18n.js and app.js', async () => {
  const html = await fs.readFile(path.resolve('public/index.html'), 'utf8');
  assert.match(html, /\/i18n\.js\?v=1\.41\.6f/);
  assert.match(html, /\/app\.js\?v=1\.41\.6f/);
});

test('pipeline.js stamps approved-coordinator-plan and guards strong built apps from false minimal-shell failure', async () => {
  const src = await fs.readFile(path.resolve('src/jobs/pipeline.js'), 'utf8');
  const stampedCount = (src.match(/source:\s*'approved-coordinator-plan'/g) || []).length;
  assert.ok(stampedCount >= 2, `Expected >=2 approved-coordinator-plan stamps, got ${stampedCount}`);
  assert.match(src, /const strongBuiltApp = Boolean\(depth\.ok && Number\(depth\.score \|\| 0\) >= 80 && Number\(built\?\.writes \|\| 0\) >= 3\);/);
  assert.match(src, /const approvedSource = analysis\?\.source === 'approved-coordinator-plan' \|\| plan\?\.source === 'approved-coordinator-plan';/);
  assert.match(src, /const localShell = !approvedSource && !strongBuiltApp && \(isLocalDefaults\(analysis\) \|\| isLocalDefaults\(plan\) \|\| built\?\.fallback\)/);
});

test('AIProviderHub.candidates() avoids avoidModels when another eligible model exists, and falls back if only one exists', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-avoid-'));
  try {
    const hub = new AIProviderHub({
      cfg: { dataDir: tmpDir, ai: {} },
      db: { setting: (_k, d) => d, setSetting: () => {} },
      log: { info: () => {}, warn: () => {}, error: () => {} },
    });
    hub.state = () => ({
      routingMode: 'AUTO',
      freeOnly: false,
      allowPaidFallback: true,
      preferredModels: [],
      preferredProvider: '',
      connections: [
        {
          id: 'conn-1',
          provider: 'openai',
          apiKey: 'sk-test-123456',
          status: 'ACTIVE',
          healthState: 'HEALTHY',
          models: [
            { id: 'gpt-4o', verified: true, capabilities: { tools: { value: true } } },
            { id: 'gpt-4.1', verified: true, capabilities: { tools: { value: true } } },
          ],
        },
      ],
    });
    hub.key = (c) => c.apiKey;

    const all = hub.candidates('AGENT_CREATE', '', { includeFallbacks: true, requireTools: true });
    assert.ok(all.length >= 2, 'Expected at least 2 tool-calling models');
    const first = all[0];

    const rotated = hub.candidates('AGENT_CREATE', '', {
      includeFallbacks: true,
      requireTools: true,
      avoidModels: [`${first.conn.provider}:${first.model}`],
    });
    assert.ok(rotated.length >= 1, 'Expected remaining model after avoiding first');
    assert.notEqual(rotated[0].model, first.model, 'Expected candidate rotation away from avoided model');

    // When ALL models are avoided, never return empty solely due to avoidModels.
    const allAvoided = hub.candidates('AGENT_CREATE', '', {
      includeFallbacks: true,
      requireTools: true,
      avoidModels: all.map((p) => `${p.conn.provider}:${p.model}`),
    });
    assert.ok(allAvoided.length >= 1, 'Should not return empty when all candidates are in avoidModels');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('runAgentCreate rotates away from text-only model via avoidModels and succeeds with 1-shot file-block fallback without looping', async () => {
  const dest = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-agent-recover-'));
  try {
    const calls = [];
    const ai = {
      async complete(opts) {
        calls.push({ requireTools: opts.requireTools, avoidModels: opts.avoidModels || [] });
        if (opts.requireTools) {
          // Simulate a text-only model refusing to call tools on attempts 1 and 2.
          const model = opts.avoidModels?.includes('model-a') ? 'model-b' : 'model-a';
          return {
            provider: 'mock',
            model,
            text: 'Here is a description of the app instead of tool calls.',
            toolCalls: [],
          };
        }
        // 1-shot file-block fallback returns 3 valid files.
        return {
          provider: 'mock',
          model: 'model-c',
          text: [
            '```file:package.json',
            JSON.stringify({ name: 'demo-app', version: '1.0.0', type: 'module', dependencies: { express: '^4.21.2' } }, null, 2),
            '```',
            '```file:src/server.js',
            "import express from 'express'; const app = express(); app.get('/', (_q, r) => r.send('ok')); app.listen(3000);",
            '```',
            '```file:public/index.html',
            '<!doctype html><html><body><h1>Demo App</h1></body></html>',
            '```',
          ].join('\n'),
        };
      },
    };

    const result = await runAgentCreate({
      ai,
      project: { id: 'p-test', name: 'Demo App', slug: 'demo-app', idea: 'Simple note app' },
      plan: { name: 'Demo App', features: ['Notes'] },
      dest,
      enableFileBlockFallback: true,
    });

    assert.equal(result.protocol, 'file-block');
    assert.equal(result.fallback, true);
    assert.ok(result.writes >= 3);

    const toolCalls = calls.filter((c) => c.requireTools);
    const fbCalls = calls.filter((c) => !c.requireTools);
    assert.ok(toolCalls.length >= 2 && toolCalls.length <= 6, `Bounded tool calls expected, got ${toolCalls.length}`);
    assert.equal(fbCalls.length, 1, 'File-block fallback must run at most once');
    assert.ok(fbCalls[0].avoidModels.includes('model-a'), 'Fallback should avoid model-a');
    assert.ok(fbCalls[0].avoidModels.includes('mock:model-a'), 'Fallback should avoid mock:model-a');
    assert.ok(fbCalls[0].avoidModels.includes('model-b'), 'Fallback should avoid model-b');
  } finally {
    await fs.rm(dest, { recursive: true, force: true });
  }
});
