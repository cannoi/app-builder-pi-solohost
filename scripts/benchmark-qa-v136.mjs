#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config/index.js';
import { createLogger } from '../src/utils/logger.js';
import { openDb } from '../src/storage/db.js';
import { ProjectManager } from '../src/projects/manager.js';
import { SnapshotStore } from '../src/projects/snapshots.js';
import { JobQueue } from '../src/jobs/queue.js';
import { BuildRunner } from '../src/docker/runner.js';
import { Sandbox } from '../src/sandbox/native.js';
import { registerPipeline } from '../src/jobs/pipeline.js';
import { createCostCollector, withCostTracking, recordAiCall, snapshotCost } from '../src/qa/cost-tracker.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const APP_DIR = path.join(ROOT, 'tests', 'fixtures', 'bubbletea-express');

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, ...v] = a.replace(/^--/, '').split('=');
    return [k, v.join('=') || 'true'];
  }),
);
const RUNS = Math.max(1, Number(args.runs || 3));
const OUT_FILE = args.out ? path.resolve(ROOT, args.out) : null;
const VERSION = args.label || 'v1.35.1';

function median(nums) {
  const sorted = [...nums].sort((a, b) => a - b);
  if (!sorted.length) return 0;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

async function runSingle(mode = 'good') {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'bench-qa-'));
  const cfg = loadConfig();
  cfg.dataDir = path.join(tmp, 'data');
  cfg.projectsDir = path.join(tmp, 'projects');
  cfg.ai.geminiKey = 'test-key';
  const log = createLogger('error');
  const db = openDb(cfg.dataDir);
  const snapshots = new SnapshotStore({ cfg, db, log });
  const projects = new ProjectManager({ cfg, db, log, snapshots });
  const jobs = new JobQueue({ db, log });
  const runner = new BuildRunner({ cfg, log });
  const sandbox = new Sandbox({ runner });

  const css = await fs.readFile(path.join(APP_DIR, 'public/styles.css'), 'utf8');
  const html = await fs.readFile(path.join(APP_DIR, 'public/index.html'), 'utf8');
  const js = await fs.readFile(path.join(APP_DIR, 'public/app.js'), 'utf8');

  function goodDarkMode() {
    const darkVars = `\n/* Dark theme */\n:root[data-theme="dark"] {\n  --primary: #d4a373;\n  --primary-hover: #e6b88a;\n  --accent: #b9855a;\n  --bg-cream: #14100d;\n  --card-bg: #1e1814;\n  --text-main: #f3e9e0;\n  --text-sub: #b8a99c;\n  --border-color: #3a2f27;\n}\n:root[data-theme="dark"] button[type="submit"] { color: #14100d; }\n@media (prefers-color-scheme: dark) {\n  :root:not([data-theme="light"]) {\n    --primary: #d4a373; --primary-hover: #e6b88a; --accent: #b9855a;\n    --bg-cream: #14100d; --card-bg: #1e1814; --text-main: #f3e9e0; --text-sub: #b8a99c; --border-color: #3a2f27;\n  }\n  :root:not([data-theme="light"]) button[type="submit"] { color: #14100d; }\n}\n.theme-toggle { background: none; border: 1px solid var(--border-color); color: var(--text-main); border-radius: 999px; padding: 6px 10px; cursor: pointer; }\n`;
    const toggleJs = `\n// Theme toggle\n(function () {\n  const root = document.documentElement;\n  const saved = (() => { try { return localStorage.getItem('theme'); } catch { return null; } })();\n  if (saved) root.setAttribute('data-theme', saved);\n  const btn = document.getElementById('theme-toggle');\n  if (btn) btn.addEventListener('click', () => {\n    const next = root.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';\n    root.setAttribute('data-theme', next);\n    try { localStorage.setItem('theme', next); } catch {}\n  });\n})();\n`;
    const withBtn = html.replace(/(<header[^>]*>)/, '$1<button id="theme-toggle" class="theme-toggle" type="button" aria-label="Toggle dark mode">🌓</button>');
    return {
      root_cause: 'No dark theme tokens and no theme toggle existed.',
      risk: 'low',
      explanation: 'Added dark CSS variables (data-theme + prefers-color-scheme), a toggle button and persistence.',
      files: [
        { path: 'public/styles.css', content: css + darkVars },
        { path: 'public/index.html', content: withBtn === html ? html.replace(/<body([^>]*)>/, '<body$1><button id="theme-toggle" class="theme-toggle" type="button" aria-label="Toggle dark mode">🌓</button>') : withBtn },
        { path: 'public/app.js', content: js + toggleJs },
      ],
    };
  }

  const aiCalls = [];
  const ai = {
    status: () => ({ configured: true, gemini: true, primary: 'gemini' }),
    async completeJson({ task, prompt }) {
      const bytes = Buffer.byteLength(String(prompt || ''), 'utf8');
      aiCalls.push({ task, bytes });
      recordAiCall({ task, promptBytes: bytes });
      if (mode === 'quota') {
        const e = new Error('The provider is temporarily unavailable.');
        e.code = 'AI_UNAVAILABLE';
        throw e;
      }
      return { provider: 'mock', model: 'mock-model', json: goodDarkMode() };
    },
    async complete({ task, prompt }) {
      const bytes = Buffer.byteLength(String(prompt || ''), 'utf8');
      aiCalls.push({ task, bytes });
      recordAiCall({ task, promptBytes: bytes });
      return { provider: 'mock', model: 'mock-model', text: JSON.stringify(goodDarkMode()) };
    },
  };

  registerPipeline({ cfg, db, log, ai, projects, snapshots, jobs, github: { configured: () => false }, releases: {}, runner, sandbox });
  const project = await projects.create({ name: 'BubbleTea Express', idea: 'milk tea shop app' });
  const src = projects.sourceDir(project.slug);
  await fs.cp(APP_DIR, src, { recursive: true, force: true });

  const collector = createCostCollector(`bubbletea:${mode}`);
  const done = await withCostTracking(collector, async () => {
    const job = jobs.enqueue({
      type: 'mission_task',
      projectId: project.id,
      payload: {
        missionId: 'm1',
        taskId: 't1',
        projectId: project.id,
        builderMode: 'IMPLEMENT',
        spec: {
          kind: 'code',
          title: 'Add dark mode',
          goal: 'Add a dark mode (giao diện tối) to the app with a toggle and persisted preference',
          acceptance: ['Dark theme is available and togglable'],
        },
        attempt: 1,
        language: 'Vietnamese',
      },
    });
    await jobs.kick(job);
    return jobs.get(job.id);
  });

  const r = done?.result || {};
  const cost = snapshotCost(collector);
  const darkVarsApplied = await fs.readFile(path.join(src, 'public/styles.css'), 'utf8')
    .then((txt) => txt.includes('data-theme="dark"'))
    .catch(() => false);

  db.close();
  await fs.rm(tmp, { recursive: true, force: true });

  const debuggingCalls = aiCalls.filter((c) => c.task === 'DEBUGGING');
  return {
    jobStatus: done?.status,
    resultStatus: r.status,
    darkModePreserved: darkVarsApplied,
    aiCalls: aiCalls.length,
    debuggingCalls: debuggingCalls.length,
    maxDebuggingPromptBytes: debuggingCalls.reduce((m, c) => Math.max(m, c.bytes), 0),
    chromiumLaunches: cost.chromiumLaunches,
    serverSpawns: cost.serverSpawns,
    duplicateChecks: cost.duplicateChecks,
    checksCount: cost.checksCount,
    durationMs: cost.durationMs,
    errors: (r.errors || []).map((e) => e.code),
  };
}

const goodRuns = [];
for (let i = 0; i < RUNS; i += 1) {
  goodRuns.push(await runSingle('good'));
}

const report = {
  version: VERSION,
  fixture: 'bubbletea-express',
  task: 'Add dark mode',
  runs: RUNS,
  timestamp: new Date().toISOString(),
  samples: goodRuns,
  medians: {
    passedCount: goodRuns.filter((r) => r.resultStatus === 'passed').length,
    falseFailCount: goodRuns.filter((r) => r.resultStatus !== 'passed').length,
    aiCalls: median(goodRuns.map((r) => r.aiCalls)),
    debuggingCalls: median(goodRuns.map((r) => r.debuggingCalls)),
    maxDebuggingPromptBytes: median(goodRuns.map((r) => r.maxDebuggingPromptBytes)),
    chromiumLaunches: median(goodRuns.map((r) => r.chromiumLaunches)),
    serverSpawns: median(goodRuns.map((r) => r.serverSpawns)),
    duplicateChecks: median(goodRuns.map((r) => r.duplicateChecks)),
    durationMs: median(goodRuns.map((r) => r.durationMs)),
  },
};

if (OUT_FILE) {
  await fs.mkdir(path.dirname(OUT_FILE), { recursive: true });
  await fs.writeFile(OUT_FILE, JSON.stringify(report, null, 2), 'utf8');
}
console.log(JSON.stringify(report, null, 2));
