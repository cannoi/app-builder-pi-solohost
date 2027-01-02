import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function packageVersion() {
  try {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    return String(pkg.version || '0.0.0');
  } catch {
    return process.env.npm_package_version || '0.0.0';
  }
}

export function loadConfig() {
  const config = {
    port: Number(process.env.PORT || 3000),
    bind: process.env.FACTORY_BIND || process.env.BIND || '0.0.0.0',
    dataDir: process.env.DATA_DIR || './data',
    workspaceDir: process.env.WORKSPACE_DIR || './workspace',
    projectsDir: process.env.PROJECTS_DIR || './projects',
    templatesDir: process.env.TEMPLATES_DIR || './templates',
    logLevel: process.env.LOG_LEVEL || 'info',
    locale: process.env.APP_LOCALE || 'en',
    feedbackHub: {
      hubId: process.env.SHFH_HUB_ID || 'SHFH-CANNOI-0905428801',
      url: String(process.env.SHFH_HUB_URL || process.env.FEEDBACK_HUB_URL || 'http://14.176.78.46:8090').replace(/\/$/, ''),
      appId: process.env.SHFH_APP_ID || process.env.FEEDBACK_APP_ID || 'app-builder-pi-solohost',
      appName: process.env.SHFH_APP_NAME || 'App Builder — Pi SoloHost',
      // Feedback ingest token is supplied strictly via server-side environment (never hardcoded).
      ingestToken: process.env.SHFH_INGEST_TOKEN || '',
      enabled: process.env.SHFH_ENABLED !== '0' && Boolean(process.env.SHFH_INGEST_TOKEN || ''),
    },
    version: packageVersion(),
    accessPassword: process.env.BUILDER_ACCESS_PASSWORD || process.env.ACCESS_PASSWORD || '',
    runtime: {
      mode: process.env.PREVIEW_MODE || 'auto',
      podman: { apiUrl: process.env.PODMAN_API_URL || process.env.SANDBOX_PODMAN_API_URL || process.env.CONTAINER_SANDBOX_PODMAN_API_URL || '' },
    },
    preview: {
      requireInternet: String(process.env.PREVIEW_REQUIRE_INTERNET || 'true').toLowerCase() === 'true',
      requireBrowserTest: String(process.env.PREVIEW_REQUIRE_BROWSER_TEST || 'true').toLowerCase() === 'true',
    },
    branding: {
      madeByBadge: String(process.env.ENABLE_MADE_BY_BADGE ?? 'true').toLowerCase() !== 'false' && process.env.ENABLE_MADE_BY_BADGE !== '0',
    },
    ai: {
      provider: String(process.env.AI_PROVIDER || 'gemini').toLowerCase() || 'gemini',
      mode: (process.env.AI_MODE || 'single').toLowerCase() === 'council' ? 'council' : 'single',
      geminiKey: process.env.GEMINI_API_KEY || '',
      geminiModel: process.env.GEMINI_MODEL || '',
      deepseekKey: process.env.DEEPSEEK_API_KEY || '',
      deepseekModel: process.env.DEEPSEEK_MODEL || 'deepseek-v4-flash',
      minCallGapMs: process.env.AI_MIN_CALL_GAP_MS != null && process.env.AI_MIN_CALL_GAP_MS !== '' ? Number(process.env.AI_MIN_CALL_GAP_MS) : undefined,
      phaseGapMs: process.env.AI_PHASE_GAP_MS != null && process.env.AI_PHASE_GAP_MS !== '' ? Number(process.env.AI_PHASE_GAP_MS) : undefined,
    },
    github: {
      token: process.env.GITHUB_TOKEN || '',
      owner: process.env.GITHUB_OWNER || '',
      defaultVisibility: process.env.GITHUB_DEFAULT_VISIBILITY || 'private',
    },
    limits: {
      buildTimeoutSec: Number(process.env.BUILD_TIMEOUT || 900),
      sandboxTimeoutSec: Number(process.env.SANDBOX_TIMEOUT || 300),
      maxAutoFixes: Number(process.env.MAX_AUTO_FIXES || 3),
      maxConcurrentBuilds: Number(process.env.MAX_CONCURRENT_BUILDS || 1),
      maxProjectSizeMb: Number(process.env.MAX_PROJECT_SIZE_MB || 80),
      maxLogSizeMb: Number(process.env.MAX_LOG_SIZE_MB || 10),
    },
  };
  return config;
}

export function publicConfig(cfg) {
  return {
    version: cfg.version,
    bind: cfg.bind,
    locale: cfg.locale,
    engine: { provider: cfg.runtime?.podman?.apiUrl ? 'podman-api' : 'native-preview', mode: cfg.runtime?.mode || 'auto', configured: true, containerSandbox: Boolean(cfg.runtime?.podman?.apiUrl), dockerSocket: false },
    ai: { provider: cfg.ai.provider, mode: cfg.ai.mode, geminiConfigured: Boolean(cfg.ai.geminiKey), deepseekConfigured: Boolean(cfg.ai.deepseekKey), deepseekModel: cfg.ai.deepseekModel },
    branding: { madeByBadge: cfg.branding?.madeByBadge !== false },
    github: { configured: Boolean(cfg.github.token && cfg.github.owner), owner: cfg.github.owner || null },
    access: { passwordRequired: Boolean(cfg.accessPassword && String(cfg.accessPassword).length > 0) },
    feedbackHub: { configured: Boolean(cfg.feedbackHub?.ingestToken) },
  };
}
