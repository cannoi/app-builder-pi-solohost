import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { agentMode } from '../src/agent/agent-mode.js';
import { runNativeToolLoop } from '../src/agent/native-tool-loop.js';
import { isToolCallingModelId, modelSupportsTools } from '../src/ai/hub/registry.js';
import { injectPreviewBridge } from '../src/preview.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

test('v1.40.0: single unified Agent tool-calling mode with zero fallback pipeline', () => {
  const m = agentMode({});
  assert.equal(m.mode, 'agent-only');
  assert.equal(m.create, true);
  assert.equal(m.edit, true);
  assert.equal(m.repair, true);
  assert.equal(m.allowFallbackPipeline, false);

  const pipeline = read('src/jobs/pipeline.js');
  assert.match(pipeline, /runAgentCreate\(/);
  assert.match(pipeline, /runAgentRepair\(/);
  assert.doesNotMatch(pipeline, /generateCodeMultiPhase\(/);
  assert.match(pipeline, /no fallback pipeline/i);
});

test('v1.40.0: native tool loop passes requireTools and rejects JSON text fallback in strictTools mode', async () => {
  const seenOpts = [];
  const ai = {
    async complete(opts) {
      seenOpts.push(opts);
      return { text: '{"tool_actions":[{"tool":"write_file","path":"a.js","content":"x"}]}', toolCalls: [] };
    },
  };
  const executed = [];
  const res = await runNativeToolLoop({
    ai,
    executeTools: async (acts) => { executed.push(...acts); return acts.map((a) => ({ tool: a.tool, ok: true })); },
    prompt: 'Create a.js',
    allowWrite: true,
    strictTools: true,
    limits: { maxIterations: 2 },
  });
  assert.equal(seenOpts[0].requireTools, true);
  assert.equal(executed.length, 0);
  assert.equal(res.writes, 0);
  assert.equal(res.protocol, 'none');
});

test('v1.40.0: AI Provider Hub strictly filters tool-calling models', () => {
  assert.equal(isToolCallingModelId('gemini-2.5-flash'), true);
  assert.equal(isToolCallingModelId('gpt-4o'), true);
  assert.equal(isToolCallingModelId('claude-3.7-sonnet'), true);
  assert.equal(isToolCallingModelId('deepseek-chat'), true);
  assert.equal(isToolCallingModelId('qwen2.5-coder-32b-instruct'), true);

  assert.equal(isToolCallingModelId('o1-mini'), false);
  assert.equal(isToolCallingModelId('gemma-2-9b-it'), false);
  assert.equal(isToolCallingModelId('whisper-large-v3'), false);
  assert.equal(isToolCallingModelId('text-embedding-004'), false);
  assert.equal(isToolCallingModelId('gemini-2.5-flash', { probed: { tools: false } }), false);
  assert.equal(modelSupportsTools({ id: 'gpt-4o', capabilities: { tools: { value: false } } }), false);
  assert.equal(modelSupportsTools({ id: 'custom-agent', capabilities: { tools: { value: true } } }), true);

  const hub = read('src/ai/hub/hub.js');
  assert.match(hub, /AI_TOOL_CALLING_UNAVAILABLE/);
  assert.match(hub, /modelSupportsTools/);
  assert.match(hub, /TOOL_CALLING_TASKS/);
});

test('v1.40.0: Restored v1.40.3 UI integrates unified Agent controls, Plan mode first, centered random idea button, no Run/chip/title clutter & desktop-only Split Preview', () => {
  const html = read('public/index.html');
  assert.match(html, /class="hero"/);
  assert.match(html, /src="\/banner\.png"/);
  assert.match(html, /<option value="auto">Auto<\/option>/);
  assert.match(html, /class="workspaceGrid"\s+id="workspaceGrid"/);
  assert.doesNotMatch(html, /class="workspaceGrid preview-open"/);
  assert.match(html, /id="previewPane"/);
  assert.match(html, /id="previewInspectBtn"/);
  assert.match(html, /id="previewInspectBanner"/);
  assert.match(html, /id="previewInspectCancelBtn"/);
  assert.match(html, /id="planModeBtn"/);
  assert.match(html, /id="stFeedbackLogsDetails"/);
  assert.doesNotMatch(html, /id="contextChip"/);
  assert.doesNotMatch(html, /id="btnRun"/);
  assert.match(html, /id="planModeBtn"[\s\S]*?id="btnPublish"[\s\S]*?id="btnVersions"/);
  assert.doesNotMatch(html, /trà sữa|milk.?tea/i);
  assert.doesNotMatch(html, /id="aiFab"/);
  assert.doesNotMatch(html, /id="aiPanel"/);
  assert.doesNotMatch(html, /src="\/ai-panel\.js/);
  assert.doesNotMatch(html, /id="hubModel"/);
  assert.doesNotMatch(html, /id="hubLoadModels"/);
  assert.doesNotMatch(html, /<details[^>]*id="stFeedbackLogsDetails"[^>]*\bopen\b/);

  const css = read('public/styles.css');
  assert.match(css, /--bg:#0d1117/i);
  assert.match(css, /--accent:#8b7cff/i);
  assert.match(css, /#app\.has-desktop-preview/);
  assert.match(css, /@media \(min-width: 1024px\)/);
  assert.match(css, /@media \(max-width: 1023px\)[\s\S]*?\.previewPane\s*\{\s*display:\s*none;/);
  assert.match(css, /\.workspaceGrid\.mobile-preview-open \.previewPane:not\(\[hidden\]\)\s*\{\s*display:\s*flex;/);
  assert.match(css, /\.welcomeCard\.welcomeCardCentered/);
  assert.match(css, /\.previewInspectBanner/);

  const appJs = read('public/app.js');
  assert.match(appJs, /SAMPLE_IDEAS_VI/);
  assert.match(appJs, /SAMPLE_IDEAS_EN/);
  assert.match(appJs, /pickRandomSampleIdea/);
  assert.match(appJs, /welcomeCardCentered/);
  assert.match(appJs, /welcomeIdeaBtn/);
  assert.doesNotMatch(appJs, /<h2>\$\{title\}<\/h2>/);
  assert.doesNotMatch(appJs, /Try: milk-tea shop app|Create a milk-tea shop app/i);
  assert.match(appJs, /mobile-preview-open/);
  assert.match(appJs, /has-desktop-preview/);
  assert.match(appJs, /__pafSetInspect/);
  assert.match(appJs, /paf-bridge-ready/);
});

test('v1.40.0: Preview bridge supports interactive element picker postMessage protocol', () => {
  const out = injectPreviewBridge('<!doctype html><html><head><title>App</title></head><body><h1>Hi</h1></body></html>', 'demo');
  assert.match(out, /paf-inspect-toggle/);
  assert.match(out, /paf-element-selected/);
  assert.match(out, /paf-bridge-ready/);
  assert.match(out, /__pafSetInspect/);
  assert.match(out, /pointerdown/);
  assert.match(out, /touchstart/);
  assert.match(out, /friendlyKind/);
  assert.match(out, /data-paf-inspect/);
});

test('v1.40.0: All key-creation guides include clickable browser link + Copy button and omit LAN/Personal AI Hub checkboxes', () => {
  const pc = read('public/provider-center.js');
  assert.match(pc, /copyableUrlHtml/);
  assert.match(pc, /<a class="pc-copy-url-text" href=/);
  assert.match(pc, /class="pc-open-btn" href=/);
  assert.match(pc, /data-pc-copy-url/);
  assert.match(pc, /navigator\.clipboard/);
  assert.match(pc, /github\.com\/settings\/tokens\/new/);
  assert.match(pc, /pc-copy-card/);
  assert.doesNotMatch(pc, /id="pcAllowLan"/);
  assert.doesNotMatch(pc, /id="pcIsPersonalHub"/);
  assert.doesNotMatch(pc, /function mountBaseFlags/);
});

test('v1.40.0: compose & config_options files are simplified and keep Chromium/SoloHost essentials', () => {
  for (const f of ['docker-compose.yml', 'SOLOHOST-docker-compose.yml', 'solohost/docker-compose.yml']) {
    const t = read(f);
    assert.match(t, /1\.40\.0/, f);
    assert.match(t, /pi\.ui\.primary: "true"/, f);
    assert.match(t, /127\.0\.0\.1:31881:8080/, f);
    assert.match(t, /ENGINEERING_TOOLKIT: "on"/, f);
    assert.match(t, /PLAYWRIGHT_CHROMIUM_EXECUTABLE: "\/usr\/bin\/chromium"/, f);
    assert.doesNotMatch(t, /SANDBOX_EGRESS_ALLOWLIST/, f);
  }
  for (const f of ['config_options.yml', 'SOLOHOST-config_options.yml']) {
    const t = read(f);
    assert.match(t, /fields: \[\]/, f);
    assert.doesNotMatch(t, /fixed_values:/, f);
  }
});

test('v1.40.0: en and vi locales contain all new studio keys', () => {
  const en = JSON.parse(read('public/locales/en.json'));
  const vi = JSON.parse(read('public/locales/vi.json'));
  for (const k of ['hero.title', 'hero.subtitle', 'agent.planMode', 'preview.pickElement', 'st.autoModelNote', 'st.feedbackAndLogs', 'pc.copyLink', 'pc.copied']) {
    assert.ok(en[k], `en missing ${k}`);
    assert.ok(vi[k], `vi missing ${k}`);
  }
});
