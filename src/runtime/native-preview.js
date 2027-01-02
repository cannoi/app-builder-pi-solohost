/**
 * NativePreview — Preview Engine 3.0 (Podman-free)
 *
 * Pipeline (matches the target architecture):
 *   Project Workspace → Runtime Orchestrator → Runtime (web / other)
 *   → Isolated Preview + Gateway → Browser Testing Agent → report
 *
 * Rules this engine enforces:
 *  - A preview is "passed" ONLY when a real process (or static server) answered
 *    HTTP. A failed / crashed / never-started app is never reported as passed.
 *  - Every failure carries a stable reasonCode + plain-language message (en/vi).
 *  - Ports come from a reserving allocator: concurrent previews never collide,
 *    and a port conflict is retried on a fresh port.
 *  - Each preview owns its process group; stopping one never touches another.
 *  - status() is live: it reports crashed / not_responding instead of stale "running".
 */

import fs from 'node:fs/promises';
import fssync from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { runPlaywrightE2E } from '../testing/playwright.js';
import { runBackendQa, scanSourceSecurity } from '../testing/backend-qa.js';
import { PREVIEW_MIME as MIME } from '../preview-mime.js';
import { detectAppProfile, commandExists } from './runtime-orchestrator.js';
import { evaluateAcceptanceGate, GATE_OUTCOMES } from './acceptance-gate.js';
import { detectBackendApiSignals, shouldRunBackendQa } from './backend-signals.js';
import { verifyRequiredDatabases } from './database-adapters.js';
import { validateSoloHostPackage } from './solohost-package-validator.js';
import { allocatePort, releasePort } from './port-allocator.js';
import { registerPreviewSession, unregisterPreviewSession } from './preview-gateway.js';
import { reasonMessages } from './preview-messages.js';
import { autoHealPreviewConfigFromError, preparePreviewEnv, sanitizeStartCommandForPreview } from './preview-env.js';
import { prepareNativeDependencies } from '../engineering/native-shims.js';
import {
  createPreviewEvidenceRecorder,
  saveBrowserCheckReport,
  resolveProjectMetadataDir,
  resolveProjectArtifactsDir,
} from './preview-evidence.js';
import {
  createEvidenceEnvelope,
  fromPlaywrightResult,
  fromBackendQaResult,
} from '../qa/evidence.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const processes = new Map(); // projectSlug → preview state

// Environment variables that are NEVER passed to generated applications
const DENIED_ENV = new Set([
  'GEMINI_API_KEY', 'DEEPSEEK_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY',
  'GITHUB_TOKEN', 'GH_TOKEN', 'GIT_TOKEN', 'NPM_TOKEN',
  'SHFH_INGEST_TOKEN', 'BUILDER_ACCESS_PASSWORD', 'ACCESS_PASSWORD',
  'DATABASE_URL', 'DB_PASSWORD', 'REDIS_URL', 'SECRET_KEY',
]);

const INSTALL_TIMEOUT_MS = 180_000;

/**
 * v1.43.1: unique per-app secrets (SESSION_SECRET, ADMIN_PASSWORD, DB path ...) are stored in
 * <project>/metadata/app-secrets.env — outside the source tree — and injected here at run time.
 * Explicit envOverrides always win. Missing/unreadable file => {} (the app falls back to per-process random values).
 */
export async function loadAppSecretsEnv(sourcePath, projectRoot = null) {
  const candidates = [];
  if (projectRoot) candidates.push(path.join(path.resolve(String(projectRoot)), 'metadata', 'app-secrets.env'));
  if (sourcePath) candidates.push(path.join(path.dirname(String(sourcePath || '')), 'metadata', 'app-secrets.env'));
  for (const file of candidates) {
    try {
      const text = await fs.readFile(file, 'utf8');
      const out = {};
      for (const line of text.split(/\r?\n/)) {
        const m = line.match(/^\s*([A-Z][A-Z0-9_]*)\s*=\s*(.*?)\s*$/);
        if (m) out[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
      }
      return out;
    } catch { /* try next candidate */ }
  }
  return {};
}

export class NativePreview {
  constructor({ cfg, log, browserFactory = null } = {}) {
    this.cfg = cfg;
    this.log = log;
    this.browserFactory = browserFactory;
  }

  /**
   * Main entry — run the application under the right runtime and verify it.
   */
  async run({
    sourcePath,
    projectSlug,
    timeout = 180,
    keepRunning = true,
    acceptancePlan = null,
    captureImages = false,
    skipInternetProbe = false,
    envOverrides = null,
    metadataDir = null,
    artifactsDir = null,
    projectRoot = null,
    signal = null,
    skipVerification = false,
  }) {
    sourcePath = path.resolve(sourcePath);
    const safe = slug(projectSlug);
    if (signal?.aborted) return failure(null, 'CANCELLED', 'Sandbox verification was cancelled.', { phase: 'cancelled' });
    const started = Date.now();
    await this.stop({ projectSlug: safe }).catch(() => {});
    const effMetaDir = metadataDir || (projectRoot ? path.join(path.resolve(String(projectRoot)), 'metadata') : resolveProjectMetadataDir(sourcePath));
    const effArtifactsDir = artifactsDir || (projectRoot ? path.join(path.resolve(String(projectRoot)), 'artifacts') : resolveProjectArtifactsDir(sourcePath));
    const recorder = createPreviewEvidenceRecorder({ metadataDir: effMetaDir, sourceDir: sourcePath, projectSlug: safe });

    // 1. Validate the manifest before any auto-repair, then prepare safe dependency replacements.
    const initialPkgCheck = await readPackageJson(sourcePath);
    if (initialPkgCheck.invalid) {
      recorder.recordLine(initialPkgCheck.error, 'system');
      await recorder.endEpoch();
      return failure(null, 'INVALID_PACKAGE_JSON', initialPkgCheck.error, { phase: 'validate' });
    }
    const nativeRepair = await prepareNativeDependencies(sourcePath);
    if (nativeRepair.error) {
      recorder.recordLine(nativeRepair.error, 'system');
      await recorder.endEpoch();
      return failure(null, 'NATIVE_SHIM_PREPARATION_FAILED', nativeRepair.error, { phase: 'dependencies' });
    }
    const pkgCheck = await readPackageJson(sourcePath);
    if (pkgCheck.invalid) {
      recorder.recordLine(pkgCheck.error, 'system');
      await recorder.endEpoch();
      return failure(null, 'INVALID_PACKAGE_JSON', pkgCheck.error, { phase: 'validate' });
    }

    // Detect full runtime profile (including database requirements & compose graph).
    const appProfile = await detectAppProfile(sourcePath);
    const fullStackSignals = await detectBackendApiSignals(sourcePath);
    const profile = {
      ...(appProfile.runtimeProfile || {}),
      has_api_routes: fullStackSignals.hasApiRoutes,
    };
    this.log?.info?.(`[preview] runtime_id=${profile.runtime_id} framework=${profile.framework} support=${profile.support_status} confidence=${profile.confidence}`);

    if (!profile.preview_supported && profile.runtime_id === 'unknown') {
      return failure(null, 'NO_ENTRY', 'Nothing to preview yet. Tap Build first.', { phase: 'validate', runtimeProfile: profile });
    }
    if (!profile.preview_supported) {
      const code = profile.reason_code || (profile.runtime_id === 'container-app' ? 'CONTAINER_ONLY' : 'NO_ENTRY');
      const soloHostLimited = fullStackSignals.hasSoloHostFiles
        ? await validateSoloHostPackage(sourcePath).catch(() => null)
        : null;
      const limitedGate = evaluatePreviewGate({
        profile,
        health: false,
        browserResult: { status: 'skipped' },
        soloHostValidation: soloHostLimited,
      });
      return {
        status: 'preview_limited',
        gateStatus: 'preview_limited',
        runtime: 'native-preview',
        runtimeProfile: profile,
        soloHostValidation: soloHostLimited,
        gate: limitedGate,
        hybrid_gate: limitedGate.hybrid_gate || null,
        reasonCode: code,
        health: false,
        error: profile.unsupported_reason || 'This app cannot be previewed here.',
        guidance: profile.guidance,
        message: profile.guidance,
      };
    }

    await recorder.beginEpoch({ runtimeId: profile.runtime_id }).catch(() => {});

    const instanceId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const state = {
      instanceId,
      slug: safe,
      sourcePath: path.resolve(sourcePath),
      server: null,
      child: null,
      port: null,
      ownedPorts: [],
      startedAt: Date.now(),
      stdout: '',
      stderr: '',
      profile,
      pid: null,
      exit: null,
      spawnError: null,
      stopping: false,
      recorder,
      envOverrides: { ...(await loadAppSecretsEnv(sourcePath, projectRoot)), ...(envOverrides && typeof envOverrides === 'object' ? envOverrides : {}) },
      signal,
      healedTags: new Set(),
      healedWarnings: [],
      envWarnings: [],
    };
    processes.set(safe, state);
    const abortHandler = () => { state.cancelled = true; this.stop({ projectSlug: safe, instanceId }).catch(() => {}); };
    signal?.addEventListener('abort', abortHandler, { once: true });

    try {
      // 2. Start the runtime
      let launched;
      if (profile.runtime_id === 'static-web') {
        launched = await this.#startStatic(sourcePath, state);
      } else {
        launched = await this.#startProcess(sourcePath, state, pkgCheck.pkg, timeout);
      }
      if (signal?.aborted) { await this.stop({ projectSlug: safe, instanceId }).catch(() => {}); return failure(state, 'CANCELLED', 'Sandbox verification was cancelled.', { phase: 'cancelled' }); }
      if (!launched.ok) {
        recorder.recordLine(launched.error || 'Preview startup failed', 'system');
        await recorder.endEpoch({ exitCode: state.exit?.code ?? 1 }).catch(() => {});
        const res = failure(state, launched.code, launched.error, { phase: launched.phase });
        await this.stop({ projectSlug: safe, instanceId });
        return res;
      }
      const port = state.port;
      recorder.setPort(port);
      const localUrl = `http://127.0.0.1:${port}`;

      // 3. Health — real HTTP answer, from OUR process
      const health = await probeHttp(port, ['/', '/health', '/__preview_health']);
      if (!health.ok) {
        recorder.recordLine(`Health check failed: ${health.error}`, 'system');
        await recorder.endEpoch({ exitCode: state.exit?.code ?? 1 }).catch(() => {});
        const res = failure(state, 'HEALTH_FAILED', `Health check failed: ${health.error}`, { phase: 'health' });
        await this.stop({ projectSlug: safe, instanceId });
        return res;
      }
      const warnings = (state.envWarnings || []).map((w) => w.en || String(w)).filter(Boolean);
      if (health.status === 404) warnings.push('The home page returned 404 (the app answers, but "/" is empty).');

      // 4. Verify core assets & user-facing preview proxy path (/preview/<slug>/__app__/) when Builder server is reachable
      try {
        const assetIssues = [];
        const checkHttp = async (url, label) => {
          const ac = new AbortController();
          const t = setTimeout(() => ac.abort(), 3500);
          try {
            const resp = await fetch(url, { signal: ac.signal });
            const body = await resp.text();
            return { ok: resp.status === 200, status: resp.status, size: body.trim().length, body, label };
          } catch (e) {
            return { ok: false, status: 0, size: 0, body: '', label, err: String(e?.message || e) };
          } finally {
            clearTimeout(t);
          }
        };
        const rootCheck = await checkHttp(localUrl, '/');
        if (!rootCheck.ok || rootCheck.size === 0) assetIssues.push(`Root page invalid (status=${rootCheck.status}, size=${rootCheck.size})`);
        for (const asset of ['/app.js', '/styles.css', '/api/health']) {
          const resAsset = await checkHttp(`${localUrl.replace(/\/+$/, '')}${asset}`, asset);
          // Only flag missing asset when referenced in HTML or for /api/health if declared
          const referenced = asset === '/api/health'
            ? /\/api\/health/.test(rootCheck.body || '')
            : (rootCheck.body || '').includes(asset.slice(1));
          if (referenced && !resAsset.ok) assetIssues.push(`${asset} returned HTTP ${resAsset.status}`);
        }
        if (keepRunning) {
          registerPreviewSession(safe, { upstream: localUrl, hostPort: port, engine: 'native-preview', runtime_id: profile.runtime_id });
          const builderPort = Number(process.env.PORT || 0);
          if (builderPort > 0 && builderPort !== port) {
            const proxyUrl = `http://127.0.0.1:${builderPort}/preview/${encodeURIComponent(safe)}/__app__/`;
            const px = await checkHttp(proxyUrl, proxyUrl);
            if (!px.ok || px.size === 0) {
              warnings.push(`Preview proxy path check returned HTTP ${px.status} (size=${px.size}) for ${proxyUrl}`);
            }
          }
        }
        if (assetIssues.length) warnings.push(...assetIssues);
      } catch { /* non-fatal */ }

      // 5. Browser Testing Agent
      if (signal?.aborted) { await this.stop({ projectSlug: safe, instanceId }).catch(() => {}); return failure(state, 'CANCELLED', 'Sandbox verification was cancelled.', { phase: 'cancelled' }); }
      if (skipVerification) {
        if (keepRunning) {
          registerPreviewSession(safe, { upstream: localUrl, hostPort: port, engine: 'native-preview', runtime_id: profile.runtime_id });
        }
        return {
          status: 'passed',
          gateStatus: 'preview_verified',
          verificationStatus: 'VERIFIED_HTTP',
          runtime: 'native-preview',
          runtimeProfile: profile,
          support_status: profile.support_status || null,
          hostPort: port,
          url: localUrl,
          previewPath: `/preview/${safe}/`,
          health: true,
          rootStatus: health.status,
          warnings,
          previewEnvWarnings: state.envWarnings || [],
          browser: { status: 'skipped', reason: 'Verification reused from staged sandbox', evidence: { browserAvailable: true, loaded: true } },
          e2e: { status: 'skipped', reason: 'Verification reused from staged sandbox', evidence: { browserAvailable: true, loaded: true } },
          evidenceLevel: 'http',
          durationMs: Date.now() - started,
        };
      }
      let browserResult = null;
      const requireBrowser = this.cfg?.preview?.requireBrowserTest !== false;
      const shotFile = effArtifactsDir
        ? path.join(effArtifactsDir, `ui-${Date.now().toString(36)}.png`)
        : null;
      const hasUi = Boolean(state.publicDir || await resolvePublicDir(sourcePath));
      const shouldRunFullStackUi = Boolean(
        acceptancePlan?.fullStackScenario === true
        || (!acceptancePlan?.skipFullStackUi && requireBrowser && hasUi && (fullStackSignals.hasApiRoutes || fullStackSignals.hasCrudRoutes || (profile.database_requirements || []).length > 0)),
      );
      if (requireBrowser) {
        try {
          if (process.env.QA_ENGINE !== 'legacy' && !this.browserFactory) {
            const { runBrowserQa } = await import('../qa/browser/engine.js');
            const viewports = Array.isArray(acceptancePlan?.viewports) && acceptancePlan.viewports.length
              ? acceptancePlan.viewports
              : ['desktop', 'mobile'];
            const br = await runBrowserQa({
              url: localUrl,
              viewports,
              screenshotPath: shotFile,
              timeoutMs: Math.max(15000, (timeout - 30) * 1000),
              captureScreenshots: Boolean(captureImages),
              verificationActions: acceptancePlan?.actions || acceptancePlan?.verificationActions || null,
              fullStackScenario: acceptancePlan?.fullStackScenario ?? shouldRunFullStackUi,
              strictInteraction: Boolean(acceptancePlan?.strictInteraction),
              a11yCheck: true,
              heuristicInteract: Boolean(acceptancePlan?.heuristicInteract),
              evidenceDir: effArtifactsDir,
            });
            browserResult = {
              status: br.ok ? 'passed' : (br.status === 'NOT_AVAILABLE' ? 'skipped' : 'failed'),
              ui_url: localUrl,
              test_metrics: { page_title: br.title || '', load_time_ms: br.loadTimeMs || 0 },
              error: br.ok ? null : (br.error || br.summary || 'Browser QA failed'),
              reason: br.status === 'NOT_AVAILABLE' ? (br.error || br.summary) : undefined,
              qaEvidence: br.qaEvidence,
              evidence: {
                browserAvailable: br.browserAvailable !== false,
                loaded: br.status !== 'NOT_AVAILABLE' && br.failureClass !== 'navigation_failed',
                pageErrors: br.pageErrors || [],
                consoleErrors: br.consoleErrors || [],
                failedRequests: br.failedRequests || [],
                criticalRequests: br.criticalRequests || [],
                assetWarnings: br.assetWarnings || [],
                authWarnings: br.authWarnings || [],
                actionResults: br.actionResults || [],
                ...(br.themeContract ? { themeContract: br.themeContract } : {}),
                ...(br.fullStack ? { fullStack: br.fullStack } : {}),
                initialMetrics: br.initialMetrics || {},
                afterMetrics: br.afterMetrics || br.initialMetrics || {},
                domChanged: Boolean(br.domChanged),
                styleChanged: Boolean(br.styleChanged),
                canvasChanged: Boolean(br.canvasChanged),
                urlChanged: Boolean(br.urlChanged),
                inputAccepted: Boolean(br.inputAccepted),
                screenshotPath: br.screenshotPath || null,
                afterScreenshotPath: br.afterScreenshotPath || null,
                ...(br.beforeDataUrl ? { beforeDataUrl: br.beforeDataUrl } : {}),
                ...(br.afterDataUrl ? { afterDataUrl: br.afterDataUrl } : {}),
                viewports: Object.keys(br.viewports || {}),
              },
            };
          } else {
            const { recordCheckRun } = await import('../qa/cost-tracker.js').catch(() => ({}));
            recordCheckRun?.('browser:e2e', 'runtime/native-preview');
            browserResult = await runPlaywrightE2E({
              uiUrl: localUrl,
              screenshotPath: shotFile,
              timeoutMs: Math.max(15000, (timeout - 30) * 1000),
              captureImages: Boolean(captureImages),
              verificationActions: acceptancePlan?.actions || acceptancePlan?.verificationActions || null,
              fullStackScenario: acceptancePlan?.fullStackScenario ?? shouldRunFullStackUi,
              strictInteraction: Boolean(acceptancePlan?.strictInteraction),
              browserFactory: this.browserFactory || null,
              skipInternetProbe: true,
            });
          }
        } catch (err) {
          browserResult = {
            status: 'failed',
            error: String(err?.message || err).slice(0, 800),
            criteria: [],
            evidence: { browserAvailable: false, loaded: false },
          };
        }
      } else {
        browserResult = { status: 'skipped', reason: 'Browser test disabled by configuration', evidence: { browserAvailable: false, loaded: true } };
      }

      // No Chromium here → keep HTTP evidence, but say so explicitly (never pretend a browser ran)
      if (browserResult?.status === 'failed') {
        const errText = String(browserResult.error || '');
        const unavailable = /Executable doesn't exist|Failed to launch|browserType\.launch|Cannot find (?:module|package) 'playwright|ERR_MODULE_NOT_FOUND|browserAvailable.: false|CHROMIUM_NOT_INSTALLED|Chromium is not installed|Browser QA skipped/i.test(errText)
          || browserResult.evidence?.browserAvailable === false;
        if (unavailable) {
          browserResult = {
            ...browserResult,
            status: 'skipped',
            reason: 'No browser is available here; HTTP health is the only evidence.',
            error: browserResult.error,
            evidence: { ...(browserResult.evidence || {}), browserAvailable: false, loaded: false },
          };
        }
      }

      // 5. Database adapter verification, SoloHost contract check, Security scan & Backend QA
      const dbReqs = Array.isArray(profile.database_requirements) ? profile.database_requirements : [];
      const databaseResult = dbReqs.length > 0
        ? await verifyRequiredDatabases(dbReqs, {
          sourceDir: sourcePath,
          compatibility: Boolean(acceptancePlan?.allowCompatDb),
        }).catch((err) => ({ ok: false, results: [], unavailableAdapters: [], failedAdapters: ['unknown'], error: String(err?.message || err) }))
        : null;

      const soloHostValidation = fullStackSignals.hasSoloHostFiles
        ? await validateSoloHostPackage(sourcePath).catch(() => null)
        : null;

      const secScan = acceptancePlan?.precomputedSecurityScan
        || await scanSourceSecurity(sourcePath).catch((err) => ({
          ok: false, critical: 1, findings: [{ severity: 'critical', code: 'SECURITY_SCAN_UNAVAILABLE', message: `Security scan could not complete: ${String(err?.message || err).slice(0, 180)}` }],
        }));

      const shouldRunBackendQaForProject = shouldRunBackendQa({
        previewConfig: this.cfg?.preview || {},
        acceptancePlan: acceptancePlan || {},
        signals: fullStackSignals,
        profile,
      });
      let backendQaResult = null;
      if (shouldRunBackendQaForProject) {
        backendQaResult = await runBackendQa({
          sourceDir: sourcePath,
          blueprint: acceptancePlan?.blueprint || null,
          extraEnv: state.envOverrides || {},
          signal: state.signal || null,
        }).catch((err) => ({
          ok: false,
          status: 'FAIL',
          score: 0,
          reason: String(err?.message || err).slice(0, 300),
          checks: {},
          securityCritical: secScan.critical || 0,
        }));
      }

      if (signal?.aborted) { await this.stop({ projectSlug: safe, instanceId }).catch(() => {}); return failure(state, 'CANCELLED', 'Sandbox verification was cancelled.', { phase: 'cancelled' }); }

      // 6. Optional internet probe (separate, never blocks)
      let internet = { ok: true, skipped: true };
      if (!skipInternetProbe && this.cfg?.preview?.requireInternet) internet = await checkInternet();

      // Write persisted metadata evidence files when metadataDir is available
      const evidencePaths = {
        logs: effMetaDir ? path.join(effMetaDir, 'preview-evidence.json') : null,
        browserChecks: effMetaDir ? path.join(effMetaDir, 'browser-checks.json') : (shotFile || null),
        backendQa: null,
        acceptanceGate: null,
        soloHostValidation: null,
      };
      if (effMetaDir && backendQaResult) {
        const qaFile = path.join(effMetaDir, 'backend-qa.json');
        await fs.mkdir(effMetaDir, { recursive: true }).catch(() => {});
        await fs.writeFile(qaFile, JSON.stringify(backendQaResult, null, 2), 'utf8').catch(() => {});
        evidencePaths.backendQa = qaFile;
      }
      if (effMetaDir) {
        evidencePaths.acceptanceGate = path.join(effMetaDir, 'acceptance-gate.json');
      }
      if (soloHostValidation) {
        evidencePaths.soloHostValidation = evidencePaths.acceptanceGate || path.join(sourcePath, 'docker-compose.yml');
      }

      // 7. Hybrid Acceptance Gate
      const gate = evaluatePreviewGate({
        profile,
        health: true,
        browserResult,
        databaseResult,
        backendQa: backendQaResult,
        securityResult: secScan,
        soloHostValidation,
        evidencePaths,
      });
      if (effMetaDir && gate.hybrid_gate) {
        await fs.mkdir(effMetaDir, { recursive: true }).catch(() => {});
        await fs.writeFile(path.join(effMetaDir, 'acceptance-gate.json'), JSON.stringify(gate.hybrid_gate, null, 2), 'utf8').catch(() => {});
      }

      let pipelineStatus = gate.status === 'preview_verified' || gate.verificationStatus === 'VERIFIED_HTTP' ? 'passed'
        : gate.status === 'preview_failed' ? 'failed'
          : gate.status;
      const evidenceLevel = browserResult?.status === 'passed' ? 'browser' : 'http';

      // Crash during verification? Never claim success for a dead app.
      if (pipelineStatus === 'passed' && state.exit && state.child) {
        const res = failure(state, 'PROCESS_EXITED', `The app stopped (exit code ${state.exit.code}).`, { phase: 'health' });
        await this.stop({ projectSlug: safe, instanceId });
        return res;
      }

      const qaEvidence = createEvidenceEnvelope({
        phase: 'post_change',
        scope: {
          changedFiles: [],
          criteriaIds: (acceptancePlan?.criteria || []).map((c) => c.id),
          mode: acceptancePlan?.scopeMode === 'theme_only' ? 'impact' : 'full',
        },
        environment: {
          chromium: browserResult?.evidence?.browserAvailable === false ? 'missing' : 'available',
          viewports: Array.isArray(acceptancePlan?.viewports) && acceptancePlan.viewports.length ? acceptancePlan.viewports : ['desktop', 'mobile'],
        },
        checks: [
          ...fromPlaywrightResult(browserResult || {}),
          ...fromBackendQaResult(backendQaResult),
        ],
        artifacts: {
          screenshots: [browserResult?.evidence?.screenshotPath, browserResult?.evidence?.afterScreenshotPath].filter(Boolean),
          consoleLog: browserResult?.evidence?.consoleErrors || [],
          networkLog: browserResult?.evidence?.failedRequests || [],
        },
        cost: {
          durationMs: Date.now() - started,
        },
      });

      const result = {
        status: pipelineStatus,
        gateStatus: gate.status,
        verificationStatus: gate.verificationStatus,
        runtime: 'native-preview',
        runtimeProfile: profile,
        support_status: profile.support_status || null,
        databaseResult,
        backendQa: backendQaResult,
        soloHostValidation,
        hybrid_gate: gate.hybrid_gate || null,
        qaEvidence,
        evidencePaths,
        hostPort: port,
        url: localUrl,
        previewPath: `/preview/${safe}/`,
        health: true,
        rootStatus: health.status,
        warnings,
        previewEnvWarnings: state.envWarnings || [],
        browser: browserResult,
        e2e: browserResult,
        evidenceLevel,
        internet,
        gate,
        durationMs: Date.now() - started,
        stdout: clip(state.stdout),
        stderr: clip(state.stderr),
        logs: clip(`${state.stdout || ''}\n${state.stderr || ''}`),
        evidence: browserResult?.evidence || null,
        error: pipelineStatus === 'failed'
          ? (gate.reasons?.join('; ') || browserResult?.error || 'Preview verification failed')
          : undefined,
        reasonCode: pipelineStatus === 'failed'
          ? (gate.hybrid_gate?.mandatory_failures?.includes('SECURITY_VERIFIED') ? 'SECURITY_FAILED'
            : gate.hybrid_gate?.mandatory_failures?.includes('DATABASE_VERIFIED') ? 'DATABASE_FAILED'
            : gate.hybrid_gate?.mandatory_failures?.includes('API_VERIFIED') ? 'API_FAILED'
            : gate.hybrid_gate?.mandatory_failures?.includes('PERSISTENCE_VERIFIED') ? 'PERSISTENCE_FAILED'
            : 'BROWSER_FAILED')
          : undefined,
        message: pipelineStatus === 'failed' ? reasonMessages('BROWSER_FAILED') : undefined,
      };

      await recorder.flush().catch(() => {});

      if (effMetaDir) {
        const brEv = browserResult?.evidence || {};
        const verdict = gate.verificationStatus === 'VERIFIED_UI' ? 'VERIFIED_UI'
          : gate.verificationStatus === 'VERIFIED_HTTP' ? 'VERIFIED_HTTP'
            : gate.status === 'preview_failed' ? 'FAILED'
              : 'NOT_VERIFIED';
        const shotPaths = [brEv.screenshotPath, brEv.afterScreenshotPath]
          .filter(Boolean)
          .map((p) => {
            const base = path.basename(p);
            return `artifacts/${base}`;
          })
          .slice(0, 3);
        await saveBrowserCheckReport({
          metadataDir: effMetaDir,
          report: {
            url: localUrl,
            verdict,
            reason: gate.reasons?.join('; ') || browserResult?.reason || browserResult?.error || (verdict === 'VERIFIED_UI' ? 'Browser QA passed.' : 'HTTP health verified.'),
            viewport: { width: 1280, height: 800 },
            locale: acceptancePlan?.locale || 'en',
            durationMs: Date.now() - started,
            steps: Array.isArray(brEv.actionResults) ? brEv.actionResults.map((a, idx) => ({
              step: idx + 1,
              kind: a.kind || 'action',
              selector: a.target || '',
              ok: a.performed !== false,
              durationMs: 0,
              note: a.note || '',
            })) : [],
            consoleErrors: brEv.consoleErrors || brEv.rawConsoleErrors || [],
            pageErrors: brEv.pageErrors || [],
            failedRequests: brEv.failedRequests || [],
            ...(brEv.initialMetrics ? {
              domDiagnostics: {
                canvasCount: Number(brEv.initialMetrics.canvasCount || 0),
                buttonCount: Number(brEv.initialMetrics.buttonCount || 0),
                inputCount: Number(brEv.initialMetrics.inputCount || 0),
                imageCount: Number(brEv.initialMetrics.imageCount || 0),
                imgTagCount: Number(brEv.initialMetrics.imgTagCount || 0),
                brokenImageCount: Number(brEv.initialMetrics.brokenImageCount || 0),
                listItemCount: Number(brEv.initialMetrics.listItemCount || 0),
                emptyStateTexts: Array.isArray(brEv.initialMetrics.emptyStateTexts) ? brEv.initialMetrics.emptyStateTexts.slice(0, 3) : [],
                headings: Array.isArray(brEv.initialMetrics.headings) ? brEv.initialMetrics.headings.slice(0, 8) : [],
                bodyTextSample: String(brEv.initialMetrics.bodyTextSample || '').slice(0, 360),
                duplicateIds: brEv.initialMetrics.duplicateIds || [],
                blockingOverlays: brEv.initialMetrics.blockingOverlays || [],
                visibleControls: brEv.initialMetrics.visibleControls || [],
              },
            } : {}),
            screenshots: shotPaths,
          },
        }).catch(() => {});
      }

      if (signal?.aborted) { await this.stop({ projectSlug: safe, instanceId }).catch(() => {}); return failure(state, 'CANCELLED', 'Sandbox verification was cancelled.', { phase: 'cancelled' }); }
      // Keep an HTTP-healthy process registered for interactive preview even when
      // browser/acceptance checks did not fully pass. Users need a live backend;
      // QA status stays honest in `result` / pipelineStatus.
      const stillThisInstance = processes.get(safe)?.instanceId === instanceId;
      const processHealthy = stillThisInstance && !(state.child && state.exit);
      if (keepRunning && processHealthy) {
        const verReasons = [];
        if (pipelineStatus !== 'passed') {
          if (result?.error) verReasons.push(String(result.error).slice(0, 220));
          else verReasons.push(`Verification status: ${pipelineStatus}`);
        }
        registerPreviewSession(safe, {
          upstream: localUrl,
          hostPort: port,
          engine: 'native-preview',
          runtime_id: profile.runtime_id,
          meta: {
            pid: state.child?.pid || null,
            pipelineStatus,
            verificationPassed: pipelineStatus === 'passed',
            sourcePath: state.sourcePath || null,
            reasons: verReasons,
            verification: {
              status: pipelineStatus === 'passed' ? 'PASS' : 'WARNING',
              reasons: verReasons,
            },
          },
        });
      } else if (!processHealthy && state.exit) {
        unregisterPreviewSession(safe, { state: 'crashed', exitCode: state.exit.code ?? null, reason: result?.error || 'Process exited' });
      }
      if (!keepRunning || !processHealthy) {
        await recorder.endEpoch({ exitCode: state.exit?.code ?? null }).catch(() => {});
        await this.stop({ projectSlug: safe, instanceId });
      } else if (pipelineStatus !== 'passed') {
        // Leave the server up for the user; only close the evidence epoch.
        await recorder.endEpoch({ exitCode: state.exit?.code ?? null }).catch(() => {});
      }
      return result;
    } catch (err) {
      recorder.recordLine(String(err?.message || err), 'system');
      await recorder.endEpoch({ exitCode: state.exit?.code ?? 1 }).catch(() => {});
      const res = failure(state, 'UNKNOWN', String(err?.message || err).slice(0, 1200), { phase: 'internal', logs: String(err?.stack || err?.message || err).slice(0, 2000) });
      await this.stop({ projectSlug: safe, instanceId }).catch(() => {});
      return res;
    } finally {
      signal?.removeEventListener('abort', abortHandler);
    }
  }

  async stop({ projectSlug, instanceId = null }) {
    const key = slug(projectSlug);
    const state = processes.get(key);
    if (instanceId && state && state.instanceId !== instanceId) {
      return { status: 'unchanged', runtime: 'native-preview', projectSlug: key };
    }
    if (!instanceId || state) unregisterPreviewSession(key);
    if (!state) return { status: 'stopped', runtime: 'native-preview', projectSlug: key };
    processes.delete(key);
    state.stopping = true;
    if (state.server) { try { state.server.closeAllConnections?.(); state.server.close(); } catch { /* */ } }
    if (state.child) {
      await killProcessTree(state.child);
      const until = Date.now() + 3000;
      while (Date.now() < until && !state.exit && isAlive(state.child.pid)) await sleep(50);
      if (isAlive(state.child.pid)) { try { process.kill(-state.child.pid, 'SIGKILL'); } catch { /* */ } }
    }
    for (const p of state.ownedPorts) releasePort(p);
    state.ownedPorts = [];
    return { status: 'stopped', runtime: 'native-preview', projectSlug: key };
  }

  async stopAll() {
    const keys = [...processes.keys()];
    for (const k of keys) await this.stop({ projectSlug: k });
    return keys.length;
  }

  /**
   * Live status. Never returns "running" unless the process is alive AND the port answers.
   */
  async status({ projectSlug }) {
    const key = slug(projectSlug);
    const state = processes.get(key);
    if (!state) return { status: 'stopped', runtime: 'native-preview', hostPort: null, url: null };
    const base = { runtime: 'native-preview', hostPort: state.port, url: `http://127.0.0.1:${state.port}`, pid: state.pid, runtime_id: state.profile?.runtime_id };
    if (state.child && state.exit) {
      return { ...base, status: 'crashed', reasonCode: 'CRASHED', exitCode: state.exit.code, error: clip(state.stderr, 600), message: reasonMessages('CRASHED') };
    }
    const alive = await probeHttp(state.port, ['/', '/health', '/__preview_health'], 1500);
    if (!alive.ok) return { ...base, status: 'not_responding', reasonCode: 'HEALTH_FAILED', message: reasonMessages('HEALTH_FAILED') };
    return { ...base, status: 'running' };
  }

  listActive() {
    return [...processes.entries()].map(([k, s]) => ({ slug: k, port: s.port, pid: s.pid, runtime_id: s.profile?.runtime_id, startedAt: s.startedAt }));
  }

  usesSource({ projectSlug, sourcePath } = {}) {
    const state = processes.get(slug(projectSlug));
    if (!state || !sourcePath) return false;
    return state.sourcePath === path.resolve(sourcePath);
  }

  getLiveLogs({ projectSlug } = {}) {
    const key = slug(projectSlug);
    const state = processes.get(key);
    if (!state) return null;
    const stdout = clip(state.stdout);
    const stderr = clip(state.stderr);
    const exited = Boolean(state.child && state.exit);
    return {
      running: !exited && !state.stopping && Boolean(state.port),
      status: exited ? 'crashed' : (state.port ? 'running' : 'starting'),
      hostPort: state.port || null,
      url: state.port ? `http://127.0.0.1:${state.port}/` : null,
      pid: state.pid || null,
      exitCode: state.exit?.code ?? null,
      startedAt: state.startedAt || null,
      sourcePath: state.sourcePath || null,
      stdout,
      stderr,
      logs: clip([stdout, stderr].filter(Boolean).join('\n')),
    };
  }

  // ---------------------------------------------------------------------------

  async #startStatic(sourcePath, state) {
    const publicDir = await resolvePublicDir(sourcePath);
    if (!publicDir) return { ok: false, code: 'NO_ENTRY', error: 'No index.html found for the static page.', phase: 'startup' };
    const port = await allocatePort();
    state.ownedPorts.push(port);
    const server = createStaticServer(publicDir, state.slug);
    try { await listen(server, port); } catch (err) {
      return { ok: false, code: 'PORT_CONFLICT', error: String(err?.message || err), phase: 'startup' };
    }
    state.server = server;
    state.port = port;
    state.publicDir = publicDir;
    return { ok: true };
  }

  async #startProcess(sourcePath, state, pkg, timeoutSec) {
    const profile = state.profile;

    // Dependencies (Node: lock-aware + verified; Python: venv)
    const deps = await ensureDependencies(sourcePath, profile, pkg);
    if (!deps.ok) return { ok: false, code: deps.code, error: deps.error, phase: 'install' };

    const maxAttempts = 4;
    let lastError = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const port = await allocatePort(state.ownedPorts);
      state.ownedPorts.push(port);
      state.port = port;
      state.stdout = ''; state.stderr = ''; state.exit = null; state.spawnError = null;

      const launchSpec = prepareLaunchArgvSpec(profile, pkg, port, deps);
      const argv = launchSpec.argv;
      if (!argv) return { ok: false, code: 'MISSING_START_SCRIPT', error: 'No start command was found.', phase: 'startup' };
      if (!commandExists(argv[0]) && !argv[0].includes('/')) {
        return { ok: false, code: 'TOOLCHAIN_MISSING', error: `"${argv[0]}" is not installed here.`, phase: 'startup' };
      }
      const dataDir = path.join(sourcePath, 'data');
      try { fssync.mkdirSync(dataDir, { recursive: true }); } catch { /* */ }
      const preparedEnv = await preparePreviewEnv({
        sourceDir: sourcePath,
        userValues: state.envOverrides || {},
        inlineEnv: launchSpec.inlineEnv || {},
        port,
        dataDir,
      });
      state.envWarnings = dedupePreviewWarnings([
        ...(launchSpec.warnings || []),
        ...(preparedEnv.warnings || []),
        ...(state.healedWarnings || []),
      ]);
      if (state.envWarnings.length) {
        this.log?.info?.(`[preview] env optimized (${state.envWarnings.length}): ${state.envWarnings.map((w) => w.en).join(' | ')}`);
      }
      const child = spawnProcess(sourcePath, argv, port, state, preparedEnv.env);
      if (!child) {
        return { ok: false, code: 'TOOLCHAIN_MISSING', error: String(state.spawnError?.message || 'Runtime command could not be started.'), phase: 'startup' };
      }
      const { recordServerSpawn } = await import('../qa/cost-tracker.js').catch(() => ({}));
      recordServerSpawn?.('runtime/native-preview');
      state.child = child;
      state.pid = child.pid;

      const startupBudget = Math.max(10, Math.min(profile.runtime_id === 'vite-frontend' ? 60 : 45, timeoutSec));
      const ready = await waitForReady(state, port, startupBudget);
      if (ready.ok) {
        if (ready.port !== port) { // app ignored PORT and told us where it listens
          releasePort(port);
          state.ownedPorts = state.ownedPorts.filter((p) => p !== port);
          state.port = ready.port;
          state.ownedPorts.push(ready.port);
        }
        // Isolated Preview Gateway fallback: if Node/backend only serves /api/* + /health (GET / -> 404)
        // and the project also has public/index.html (or dist/index.html), front the backend with a
        // hybrid static + /api/* reverse proxy gateway so UI + API both resolve cleanly.
        const rootProbe = await probeHttp(state.port, ['/'], 1000);
        if (!rootProbe.ok || rootProbe.status === 404) {
          const publicDir = await resolvePublicDir(sourcePath);
          if (publicDir) {
            const gwPort = await allocatePort(state.ownedPorts);
            const gwServer = createHybridGatewayServer(publicDir, state.port, state.slug);
            try {
              await listen(gwServer, gwPort);
              state.ownedPorts.push(gwPort);
              state.server = gwServer;
              state.backendPort = state.port;
              state.port = gwPort;
              state.publicDir = publicDir;
            } catch {
              try { gwServer.close(); } catch {}
              releasePort(gwPort);
            }
          }
        }
        return { ok: true };
      }
      lastError = ready;
      const attemptLogs = `${state.stderr || ''}\n${state.stdout || ''}\n${ready.error || ''}`;
      await killProcessTree(child);
      state.child = null;

      if (attempt < maxAttempts) {
        const healed = await autoHealPreviewConfigFromError({
          sourceDir: sourcePath,
          logs: attemptLogs,
          reasonCode: ready.code,
          currentEnv: preparedEnv.env,
          currentOverrides: state.envOverrides || {},
          healedTags: state.healedTags,
          port,
          dataDir,
          discovery: preparedEnv.discovery,
          allocateAltPort: async () => {
            const extraPort = await allocatePort(state.ownedPorts);
            state.ownedPorts.push(extraPort);
            return extraPort;
          },
        }).catch(() => ({ changed: false }));

        if (healed.changed) {
          state.envOverrides = healed.envOverrides;
          state.healedWarnings.push(...(healed.warnings || []));
          state.envWarnings = dedupePreviewWarnings([...(state.envWarnings || []), ...(healed.warnings || [])]);
          this.log?.info?.(`[preview] auto-healed config on attempt ${attempt}/${maxAttempts}: ${(healed.warnings || []).map((w) => w.en).join(' | ')}`);
          continue;
        }
        if (ready.code === 'PORT_CONFLICT' && attempt < 3) {
          this.log?.warn?.(`[preview] port ${port} conflict, retrying (${attempt}/${maxAttempts})`);
          continue;
        }
      }
      break;
    }
    // Vite fallback: if dev server fails/times out, try production build + built-in static server
    if (profile.runtime_id === 'vite-frontend' && (pkg?.scripts?.build || await exists(path.join(sourcePath, 'dist/index.html')))) {
      if (pkg?.scripts?.build) {
        await runInstaller('npm', ['run', 'build'], sourcePath).catch(() => null);
      }
      const builtDir = await resolvePublicDir(sourcePath);
      if (builtDir) {
        const port = await allocatePort(state.ownedPorts);
        state.ownedPorts.push(port);
        const server = createStaticServer(builtDir, state.slug);
        try {
          await listen(server, port);
          state.server = server;
          state.port = port;
          state.publicDir = builtDir;
          return { ok: true, fallbackStatic: true };
        } catch {
          try { server.close(); } catch {}
          releasePort(port);
        }
      }
    }
    return { ok: false, code: lastError?.code || 'STARTUP_TIMEOUT', error: lastError?.error || 'The app did not start.', phase: 'startup' };
  }
}

// ---------------------------------------------------------------------------
// Failure + gate
// ---------------------------------------------------------------------------

function failure(state, code, error, extra = {}) {
  const stdout = clip(state?.stdout);
  const stderr = clip(state?.stderr);
  const classified = classifyFailure(code, `${stderr}\n${stdout}`);
  return {
    status: 'failed',
    origin: ['MISSING_DEPENDENCY', 'MISSING_START_SCRIPT', 'INVALID_PACKAGE_JSON', 'NO_ENTRY'].includes(classified.code) ? 'product' : 'preview',
    runtime: 'native-preview',
    gateStatus: 'preview_failed',
    runtimeProfile: state?.profile || null,
    health: false,
    reasonCode: classified.code,
    message: reasonMessages(classified.code),
    error: classified.detail ? `${error} (${classified.detail})` : error,
    previewEnvWarnings: state?.envWarnings || [],
    stdout,
    stderr,
    logs: clip(`${stdout}\n${stderr}\n${error || ''}`),
    ...extra,
  };
}

/** Promote a generic startup failure to a precise cause when the logs say so. */
export function classifyFailure(code, logs) {
  const text = String(logs || '');
  const missing = text.match(/Cannot find (?:module|package) '([^'/][^']*)'/);
  if (missing && ['PROCESS_EXITED', 'STARTUP_TIMEOUT', 'HEALTH_FAILED', 'MISSING_DEPENDENCY'].includes(code)) {
    return { code: 'MISSING_DEPENDENCY', detail: `missing "${missing[1]}"` };
  }
  if (/EADDRINUSE|address already in use/i.test(text) && ['PROCESS_EXITED', 'STARTUP_TIMEOUT'].includes(code)) {
    return { code: 'PORT_CONFLICT', detail: null };
  }
  if (/Missing script: "?start"?/i.test(text)) return { code: 'MISSING_START_SCRIPT', detail: null };
  return { code, detail: null };
}

export function evaluatePreviewGate({
  profile = {},
  health = false,
  browserResult = null,
  apiResult = null,
  databaseResult = null,
  backendQa = null,
  integrationResult = null,
  persistenceResult = null,
  securityResult = null,
  soloHostValidation = null,
  buildResult = null,
  deploymentResult = null,
  evidencePaths = {},
}) {
  const reasons = [];
  const br = browserResult || {};

  // Derive stage statuses honestly from real inputs
  const qaChecks = backendQa?.checks || {};
  const fullStackUi = br.evidence?.fullStack || null;

  const backendHarnessBlocked = Boolean(
    backendQa && (backendQa.status === 'BLOCKED' || backendQa.origin === 'QA_HARNESS' || backendQa.probeBlocked),
  );

  let apiStage = { status: 'NOT_TESTED', summary: '', evidencePath: evidencePaths.backendQa || null };
  if (apiResult != null) {
    apiStage = {
      status: apiResult.ok ? 'PASS' : (apiResult.status || 'FAIL'),
      summary: apiResult.summary || '',
      evidencePath: apiResult.evidencePath || evidencePaths.backendQa || null,
    };
  } else if (backendQa) {
    if (backendQa.status === 'NOT_TESTED' || backendHarnessBlocked) {
      apiStage = {
        status: 'NOT_TESTED',
        origin: backendQa.origin || 'QA_HARNESS',
        summary: backendQa.reason || 'Backend QA not tested',
        evidencePath: evidencePaths.backendQa || null,
      };
    } else {
      const apiPass = Boolean(qaChecks.apiContract?.ok && qaChecks.crudRoundTrip?.ok);
      const rawDetails = [
        !qaChecks.apiContract?.ok ? (qaChecks.apiContract?.detail || (qaChecks.apiContract?.missingEndpoints?.length ? `missing endpoints: ${qaChecks.apiContract.missingEndpoints.join(', ')}` : '')) : '',
        !qaChecks.crudRoundTrip?.ok ? (qaChecks.crudRoundTrip?.detail || qaChecks.crudRoundTrip?.error || (qaChecks.crudRoundTrip?.route ? `CRUD failed on ${qaChecks.crudRoundTrip.route}` : '')) : '',
      ].filter(Boolean);
      if (rawDetails.length === 0 && !apiPass && backendQa.reason) rawDetails.push(backendQa.reason);
      const apiFailDetails = rawDetails.join(' | ');
      apiStage = {
        status: apiPass ? 'PASS' : 'FAIL',
        summary: apiPass ? `API CRUD verified on ${qaChecks.apiContract?.route || '/api'}` : (apiFailDetails || 'API contract or CRUD check failed'),
        evidencePath: evidencePaths.backendQa || null,
      };
    }
  }

  let dbStage = { status: 'NOT_TESTED', summary: '', evidencePath: evidencePaths.acceptanceGate || evidencePaths.backendQa || null };
  if (databaseResult != null) {
    if (Array.isArray(databaseResult.results)) {
      if (databaseResult.failedAdapters?.length) {
        dbStage = {
          status: 'FAIL',
          summary: `Database probe failed: ${databaseResult.failedAdapters.join(', ')}`,
          evidencePath: evidencePaths.acceptanceGate || null,
        };
      } else if (databaseResult.unavailableAdapters?.length) {
        dbStage = {
          status: 'NOT_TESTED',
          summary: `Database adapter unavailable (${databaseResult.unavailableAdapters.join(', ')}) — NOT_TESTED`,
          evidencePath: evidencePaths.acceptanceGate || null,
        };
      } else if (databaseResult.compatibilityUsed && databaseResult.ok) {
        dbStage = {
          status: 'PARTIAL',
          summary: 'Verified with compatibility database adapter only',
          evidencePath: evidencePaths.acceptanceGate || null,
        };
      } else {
        dbStage = {
          status: databaseResult.ok ? 'PASS' : 'FAIL',
          summary: databaseResult.results.map((r) => r.summary).filter(Boolean).join('; ') || 'Database verified',
          evidencePath: evidencePaths.acceptanceGate || null,
        };
      }
    } else {
      dbStage = {
        status: databaseResult.ok === true ? (databaseResult.mode === 'compatibility' ? 'PARTIAL' : 'PASS') : (databaseResult.mode === 'unavailable' ? 'NOT_TESTED' : 'FAIL'),
        summary: databaseResult.summary || '',
        evidencePath: evidencePaths.acceptanceGate || null,
      };
    }
  }

  let integrationStage = { status: 'NOT_TESTED', summary: '', evidencePath: evidencePaths.backendQa || evidencePaths.browserChecks || null };
  if (integrationResult != null) {
    integrationStage = { status: integrationResult.ok ? 'PASS' : 'FAIL', summary: integrationResult.summary || '', evidencePath: evidencePaths.backendQa || null };
  } else if (backendQa && backendQa.status !== 'NOT_TESTED' && !backendHarnessBlocked) {
    const coherenceOk = qaChecks.uiApiCoherence?.ok !== false;
    const uiApiOk = fullStackUi?.executed ? Boolean(fullStackUi.apiOk) : true;
    const coherenceDetail = [
      ...(qaChecks.uiApiCoherence?.missingEndpoints?.length ? [`missing endpoints: ${qaChecks.uiApiCoherence.missingEndpoints.join(', ')}`] : []),
      ...(qaChecks.uiApiCoherence?.mismatches?.slice(0, 2) || []),
    ].join('; ');
    integrationStage = {
      status: coherenceOk && uiApiOk ? 'PASS' : 'FAIL',
      summary: coherenceOk && uiApiOk ? 'UI<->API integration coherent' : (fullStackUi?.error || coherenceDetail || 'UI<->API mismatch or failed API request'),
      evidencePath: evidencePaths.backendQa || evidencePaths.browserChecks || null,
    };
  } else if (fullStackUi?.executed) {
    integrationStage = {
      status: fullStackUi.apiOk ? 'PASS' : 'FAIL',
      summary: fullStackUi.apiOk ? 'UI triggered API call succeeded' : (fullStackUi.error || 'UI API call failed'),
      evidencePath: evidencePaths.browserChecks || null,
    };
  }

  let persistenceStage = { status: 'NOT_TESTED', summary: '', evidencePath: evidencePaths.backendQa || evidencePaths.browserChecks || null };
  if (persistenceResult != null) {
    persistenceStage = { status: persistenceResult.ok ? 'PASS' : 'FAIL', summary: persistenceResult.summary || '', evidencePath: evidencePaths.backendQa || null };
  } else if (backendQa && backendQa.status !== 'NOT_TESTED' && !backendHarnessBlocked) {
    const skippedCreate = Boolean(qaChecks.persistenceRestart?.skippedBecauseCreateFailed || qaChecks.crudRoundTrip?.createOk === false);
    const backendPersist = Boolean(qaChecks.persistenceRestart?.ok);
    const uiPersist = fullStackUi?.reloaded ? Boolean(fullStackUi.persistedAfterReload) : true;
    if (skippedCreate && uiPersist) {
      persistenceStage = {
        status: 'NOT_TESTED',
        summary: qaChecks.persistenceRestart?.detail || `Persistence restart check not reached because POST ${qaChecks.crudRoundTrip?.route || '/api'} failed`,
        evidencePath: evidencePaths.backendQa || evidencePaths.browserChecks || null,
      };
    } else {
      persistenceStage = {
        status: backendPersist && uiPersist ? 'PASS' : 'FAIL',
        summary: backendPersist && uiPersist
          ? 'Data survived server restart & reload'
          : (!uiPersist ? 'Created item disappeared after page.reload()' : (qaChecks.persistenceRestart?.detail || 'Created record did not persist across server restart')),
        evidencePath: evidencePaths.backendQa || evidencePaths.browserChecks || null,
      };
    }
  } else if (fullStackUi?.reloaded) {
    persistenceStage = {
      status: fullStackUi.persistedAfterReload ? 'PASS' : 'FAIL',
      summary: fullStackUi.persistedAfterReload ? 'UI state persisted across page.reload()' : 'Created item disappeared after page.reload()',
      evidencePath: evidencePaths.browserChecks || null,
    };
  }

  let securityStage = { status: 'NOT_TESTED', summary: '', evidencePath: evidencePaths.soloHostValidation || evidencePaths.backendQa || evidencePaths.acceptanceGate || null };
  if (securityResult != null || soloHostValidation != null || qaChecks.securityScan) {
    const scanOk = (securityResult?.critical ?? qaChecks.securityScan?.critical ?? 0) === 0;
    const authOk = qaChecks.auth ? qaChecks.auth.ok !== false : true;
    const soloOk = soloHostValidation
      ? soloHostValidation.checks?.every((c) => !['no_privileged', 'no_docker_socket', 'no_host_network'].includes(c.name) || c.pass)
      : true;
    securityStage = {
      status: scanOk && authOk && soloOk ? 'PASS' : 'FAIL',
      summary: scanOk && authOk && soloOk ? 'No exposed secrets or forbidden container flags' : 'Security scan / auth / container safety check failed',
      evidencePath: evidencePaths.soloHostValidation || evidencePaths.backendQa || evidencePaths.acceptanceGate || null,
    };
  }

  const stageEvidence = {
    SOURCE_VALIDATED: { status: 'PASS', summary: 'Manifest and workspace validated', evidencePath: evidencePaths.acceptanceGate || evidencePaths.logs || null },
    BUILD_PASSED: buildResult ? { status: buildResult.ok ? 'PASS' : 'FAIL', summary: buildResult.summary || '', evidencePath: evidencePaths.logs || null } : { status: 'SKIP' },
    RUNTIME_PASSED: { status: profile.preview_supported ? 'PASS' : 'FAIL', summary: profile.runtime_id || '', evidencePath: evidencePaths.logs || null },
    HTTP_VERIFIED: { status: health ? 'PASS' : 'FAIL', summary: health ? 'HTTP ok' : 'health failed', evidencePath: evidencePaths.logs || null },
    UI_VERIFIED: {
      status: br.status === 'passed' ? 'PASS' : (br.status === 'skipped' || !br.status ? 'NOT_TESTED' : 'FAIL'),
      summary: br.reason || br.error || br.status || '',
      evidencePath: evidencePaths.browserChecks || br.evidence?.screenshotPath || null,
    },
    API_VERIFIED: apiStage,
    DATABASE_VERIFIED: dbStage,
    INTEGRATION_VERIFIED: integrationStage,
    PERSISTENCE_VERIFIED: persistenceStage,
    SECURITY_VERIFIED: securityStage,
    DEPLOYMENT_VERIFIED: deploymentResult ? { status: deploymentResult.ok ? 'PASS' : 'FAIL', summary: deploymentResult.summary || '' } : { status: 'NOT_TESTED' },
  };

  let hybrid = null;
  try {
    hybrid = evaluateAcceptanceGate(stageEvidence, profile);
  } catch { hybrid = null; }

  if (!profile.preview_supported) {
    return {
      status: 'preview_limited',
      verificationStatus: 'NOT_VERIFIED',
      reasons: [profile.unsupported_reason || 'Runtime not supported for preview'],
      support_status: profile.support_status || null,
      hybrid_gate: hybrid,
      production_deployment_verified: false,
    };
  }

  if (!health) reasons.push('HTTP health check failed');
  if (br.status === 'failed') reasons.push(br.error || 'Browser verification failed');
  else if (br.status && !['passed', 'skipped'].includes(br.status)) reasons.push(`Browser status: ${br.status}`);

  const criteria = br.criteria || br.actionResults || [];
  const requiredFailed = criteria.filter((c) => c.required && c.status !== 'passed' && c.status !== 'skipped');
  if (requiredFailed.length) reasons.push(`${requiredFailed.length} required acceptance criteria failed`);

  // Mandatory Hybrid Gate failures cannot be overridden
  if (hybrid?.mandatory_failures?.length) {
    for (const st of hybrid.mandatory_failures) {
      if (st === 'UI_VERIFIED' || st === 'HTTP_VERIFIED') continue;
      const msg = stageEvidence[st]?.summary || `${st} failed`;
      if (!reasons.includes(msg)) reasons.push(msg);
    }
  }

  if (reasons.length) {
    return {
      status: 'preview_failed',
      verificationStatus: 'FAILED',
      reasons,
      support_status: profile.support_status || hybrid?.profile_support_status || null,
      hybrid_gate: hybrid,
      production_deployment_verified: false,
    };
  }
  if (br.status === 'passed') {
    return {
      status: 'preview_verified',
      verificationStatus: 'VERIFIED_UI',
      reasons: [],
      support_status: profile.support_status || null,
      hybrid_gate: hybrid,
      production_deployment_verified: false,
    };
  }
  return {
    status: 'preview_limited',
    verificationStatus: health ? 'VERIFIED_HTTP' : 'NOT_VERIFIED',
    reasons: ['UI was not verified in a browser.'],
    support_status: profile.support_status || null,
    hybrid_gate: hybrid,
    production_deployment_verified: false,
  };
}



// ---------------------------------------------------------------------------
// Package + dependencies
// ---------------------------------------------------------------------------

async function readPackageJson(sourcePath) {
  const file = path.join(sourcePath, 'package.json');
  let raw;
  try { raw = await fs.readFile(file, 'utf8'); } catch { return { pkg: null, invalid: false }; }
  try { return { pkg: JSON.parse(raw), invalid: false }; } catch (err) {
    return { pkg: null, invalid: true, error: `package.json is not valid JSON (${String(err.message).slice(0, 120)})` };
  }
}

async function exists(p) { return fs.access(p).then(() => true).catch(() => false); }

function needsDevDeps(profile, pkg) {
  if (profile.runtime_id === 'vite-frontend') return true;
  const dev = Object.keys(pkg?.devDependencies || {});
  const start = String(pkg?.scripts?.start || '');
  return dev.some((d) => new RegExp(`(^|[\\s;&|])${d.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\s|$)`).test(start));
}

export async function findMissingDeps(sourcePath, pkg, includeDev) {
  const names = [...Object.keys(pkg?.dependencies || {}), ...(includeDev ? Object.keys(pkg?.devDependencies || {}) : [])];
  const missing = [];
  for (const n of names) {
    if (!(await exists(path.join(sourcePath, 'node_modules', n, 'package.json')))) missing.push(n);
  }
  return missing;
}

async function ensureDependencies(sourcePath, profile, pkg, signal = null) {
  // Python: virtualenv for requirements.txt
  if (profile.framework === 'python' && profile.install_command) return ensurePythonDeps(sourcePath, signal);
  if (!pkg) return { ok: true, reused: true };
  if (!['vite-frontend', 'nodejs', 'unknown'].includes(profile.runtime_id)) return { ok: true, reused: true };

  const includeDev = needsDevDeps(profile, pkg);
  const total = Object.keys(pkg.dependencies || {}).length + (includeDev ? Object.keys(pkg.devDependencies || {}).length : 0);
  if (!total) return { ok: true, reused: true };

  const missing = await findMissingDeps(sourcePath, pkg, includeDev);
  if (!missing.length) return { ok: true, reused: true };

  const hasLock = await exists(path.join(sourcePath, 'package-lock.json'));
  const flags = ['--no-audit', '--no-fund', '--loglevel=error', '--ignore-scripts', includeDev ? '--include=dev' : '--omit=dev'];
  const attempts = hasLock ? [['ci', ...flags], ['install', ...flags]] : [['install', ...flags]];
  let last = null;
  for (const args of attempts) {
    last = await runInstaller('npm', args, sourcePath, signal);
    if (last.ok) {
      const still = await findMissingDeps(sourcePath, pkg, includeDev);
      if (!still.length) return { ok: true, reused: false };
      last = { ok: false, code: 'INSTALL_FAILED', error: `Libraries still missing after install: ${still.slice(0, 5).join(', ')}` };
    }
    if (last.code === 'INSTALL_TIMEOUT') break;
  }
  return { ok: false, code: last?.code || 'INSTALL_FAILED', error: last?.error || 'Install failed.' };
}

async function ensurePythonDeps(sourcePath, signal = null) {
  const venvPy = path.join(sourcePath, '.venv', 'bin', 'python');
  if (!(await exists(venvPy))) {
    const py = commandExists('python3') ? 'python3' : 'python';
    const mk = await runInstaller(py, ['-m', 'venv', '.venv'], sourcePath, signal);
    if (!mk.ok) return mk;
    const pip = await runInstaller(venvPy, ['-m', 'pip', 'install', '--disable-pip-version-check', '-q', '-r', 'requirements.txt'], sourcePath, signal);
    if (!pip.ok) return pip;
  }
  return { ok: true, python: venvPy };
}

function workerChildIdentity() {
  if (typeof process.getuid !== 'function' || process.getuid() !== 0) return {};
  const uid = Number(process.env.BUILDER_SANDBOX_EXEC_UID);
  const gid = Number(process.env.BUILDER_SANDBOX_EXEC_GID);
  if (!Number.isInteger(uid) || uid < 1000 || !Number.isInteger(gid) || gid < 1000) return {};
  return { uid, gid };
}

function runInstaller(bin, args, cwd, signal = null) {
  return new Promise((resolve) => {
    let out = '';
    let done = false;
    let timer = null;
    const finish = (r) => { if (!done) { done = true; clearTimeout(timer); signal?.removeEventListener('abort', abortHandler); resolve(r); } };
    const abortHandler = () => { if (child) killProcessTree(child).finally(() => finish({ ok: false, code: 'CANCELLED', error: 'Sandbox task was cancelled.' })); };
    let child;
    try {
      child = spawnResolved(bin, args, { cwd, env: safeEnv({}), stdio: ['ignore', 'pipe', 'pipe'], detached: true, ...workerChildIdentity() });
      if (signal?.aborted) { abortHandler(); return; }
      signal?.addEventListener('abort', abortHandler, { once: true });
    } catch (err) {
      return resolve({ ok: false, code: err.code === 'TOOLCHAIN_MISSING' || err.code === 'ENOENT' ? 'TOOLCHAIN_MISSING' : 'INSTALL_FAILED', error: String(err?.message || err) });
    }
    timer = setTimeout(() => {
      killProcessTree(child).finally(() => {
        finish({ ok: false, code: 'INSTALL_TIMEOUT', error: `Install took longer than ${Math.round(INSTALL_TIMEOUT_MS / 1000)}s.` });
      });
    }, INSTALL_TIMEOUT_MS);
    child.stdout?.on('data', (c) => { out = (out + c).slice(-2000); });
    child.stderr?.on('data', (c) => { out = (out + c).slice(-2000); });
    child.on('error', (err) => finish({ ok: false, code: err.code === 'ENOENT' ? 'TOOLCHAIN_MISSING' : 'INSTALL_FAILED', error: String(err.message).slice(0, 400) }));
    child.on('close', (code) => {
      if (code === 0) finish({ ok: true });
      else finish({ ok: false, code: 'INSTALL_FAILED', error: `${bin} ${args[0]} exited ${code}: ${out.slice(-500)}` });
    });
  });
}

// ---------------------------------------------------------------------------
// Launching
// ---------------------------------------------------------------------------

export function prepareLaunchArgvSpec(profile, pkg, port, deps = {}) {
  const scripts = pkg?.scripts || {};
  const id = profile.runtime_id;
  if (id === 'vite-frontend') {
    if (scripts.dev) return { argv: ['npm', 'run', 'dev', '--', '--host', '127.0.0.1', '--port', String(port), '--strictPort'], inlineEnv: {}, warnings: [] };
    return { argv: ['npx', '--no-install', 'vite', '--host', '127.0.0.1', '--port', String(port), '--strictPort'], inlineEnv: {}, warnings: [] };
  }
  if (id === 'nodejs' || id === 'unknown') {
    if (scripts.start) {
      const san = sanitizeStartCommandForPreview(scripts.start, { port, host: '127.0.0.1' });
      if (!san.modified && !san.hadShellOperators) {
        return { argv: ['npm', 'start', '--silent'], inlineEnv: {}, warnings: [] };
      }
      if (san.argv) {
        return { argv: san.argv, inlineEnv: san.inlineEnv || {}, warnings: san.warnings || [] };
      }
    }
    const cmd = String(profile.startup_command || '').trim();
    if (!cmd) return { argv: null, inlineEnv: {}, warnings: [] };
    const san = sanitizeStartCommandForPreview(cmd, { port, host: '127.0.0.1' });
    return {
      argv: san.argv || cmd.split(/\s+/),
      inlineEnv: san.inlineEnv || {},
      warnings: san.warnings || [],
    };
  }
  const cmd = String(profile.startup_command || '').replace(/\{PORT\}/g, String(port)).trim();
  if (!cmd) return { argv: null, inlineEnv: {}, warnings: [] };
  const hasConflict = /\b(?:PORT|HOST|BIND)\s*=|--(?:port|host|bind)\b/i.test(cmd);
  const san = hasConflict
    ? sanitizeStartCommandForPreview(cmd, { port, host: '127.0.0.1' })
    : { argv: cmd.split(/\s+/), inlineEnv: {}, warnings: [] };
  const argv = [...(san.argv || cmd.split(/\s+/))];
  if (deps.python && /^python3?$/.test(argv[0])) argv[0] = deps.python;
  return { argv, inlineEnv: san.inlineEnv || {}, warnings: san.warnings || [] };
}

export function buildLaunchArgv(profile, pkg, port, deps = {}) {
  return prepareLaunchArgvSpec(profile, pkg, port, deps).argv;
}

export function resolveSpawnCommand(bin, args = [], {
  platform = process.platform,
  execPath = process.execPath,
  npmExecPath = process.env.npm_execpath || '',
} = {}) {
  if (platform !== 'win32' || !['npm', 'npx'].includes(path.basename(bin).replace(/\.(cmd|exe)$/i, '').toLowerCase())) {
    return { bin, args };
  }

  const commandName = path.basename(bin).replace(/\.(cmd|exe)$/i, '').toLowerCase();
  const cliName = commandName === 'npm' ? 'npm-cli.js' : 'npx-cli.js';
  const cliDirs = [
    ...(npmExecPath ? [path.dirname(npmExecPath)] : []),
    path.join(path.dirname(execPath), 'node_modules', 'npm', 'bin'),
    path.resolve(path.dirname(execPath), '..', 'lib', 'node_modules', 'npm', 'bin'),
  ];
  const cliPath = cliDirs
    .map((dir) => path.join(dir, cliName))
    .find((candidate) => fssync.existsSync(candidate));
  if (!cliPath) {
    const error = new Error(`Could not locate ${cliName} for Windows Node.js at ${path.dirname(execPath)}.`);
    error.code = 'TOOLCHAIN_MISSING';
    throw error;
  }
  return { bin: execPath, args: [cliPath, ...args] };
}

function spawnResolved(bin, args, options) {
  const resolved = resolveSpawnCommand(bin, args);
  return spawn(resolved.bin, resolved.args, options);
}

function spawnProcess(sourcePath, argv, port, state, runtimeEnv = null) {
  sourcePath = path.resolve(sourcePath);
  const dataDir = path.resolve(sourcePath, 'data');
  try { fssync.mkdirSync(dataDir, { recursive: true }); } catch { /* */ }
  const env = safeEnv(runtimeEnv || {
    PORT: String(port),
    HOST: '127.0.0.1',
    BIND: '127.0.0.1',
    DATA_DIR: path.resolve(process.env.PREVIEW_DATA_DIR || dataDir),
    UPLOAD_DIR: path.join(path.resolve(process.env.PREVIEW_DATA_DIR || dataDir), 'uploads'),
    WORKSPACE_DIR: path.join(sourcePath, 'workspace'),
    PROJECTS_DIR: path.join(sourcePath, 'projects'),
    NODE_ENV: process.env.NODE_ENV === 'production' ? 'development' : (process.env.NODE_ENV || 'development'),
    PREVIEW_ONLINE: process.env.PREVIEW_ONLINE || 'true',
    BROWSER: 'none',
    CI: '1',
    APP_URL: `http://127.0.0.1:${port}`,
  });
  const [bin, ...args] = argv;
  let child;
  try {
    child = spawnResolved(bin, args, { cwd: sourcePath, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'], ...workerChildIdentity() });
  } catch (err) {
    state.spawnError = err;
    return null;
  }
  child.stdout?.on('data', (c) => {
    const chunk = String(c || '');
    state.stdout = clip(`${state.stdout}${chunk}`);
    state.recorder?.recordChunk?.('stdout', chunk);
  });
  child.stderr?.on('data', (c) => {
    const chunk = String(c || '');
    state.stderr = clip(`${state.stderr}${chunk}`);
    state.recorder?.recordChunk?.('stderr', chunk);
  });
  child.on('error', (err) => {
    state.spawnError = err;
    state.recorder?.recordLine?.(err?.message || String(err), 'system');
  });
  child.on('exit', (code, signal) => {
    if (state.stopping) return;
    state.exit = { code, signal, at: Date.now() };
    state.recorder?.endEpoch?.({ exitCode: code }).catch?.(() => {});
    unregisterPreviewSession(state.slug);
  });
  child.unref();
  return child;
}

function isAlive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

export function killProcessTree(child) {
  if (!child || !child.pid) return Promise.resolve();
  if (process.platform === 'win32') {
    return new Promise((resolve) => {
      let killer;
      try {
        killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
          windowsHide: true,
          stdio: 'ignore',
        });
      } catch {
        try { child.kill(); } catch {}
        resolve();
        return;
      }
      killer.once('error', () => {
        try { child.kill(); } catch {}
        resolve();
      });
      killer.once('close', () => {
        if (isAlive(child.pid)) {
          try { child.kill(); } catch {}
        }
        resolve();
      });
    });
  }
  try { process.kill(-child.pid, 'SIGTERM'); } catch { try { child.kill('SIGTERM'); } catch { /* */ } }
  setTimeout(() => {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* */ } }
  }, 2500).unref?.();
  return Promise.resolve();
}

function safeEnv(extra = {}) {
  const env = { ...process.env };
  for (const k of DENIED_ENV) delete env[k];
  for (const k of Object.keys(env)) {
    if (/_(KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL)$/i.test(k) || /^(AWS_|AZURE_|GCP_)/i.test(k)) delete env[k];
  }
  return { ...env, ...extra };
}

/**
 * Ports an app printed as "where I listen", e.g. "Listening on http://localhost:3000".
 * Only lines that talk about listening/serving count, so "database port 5432" is ignored.
 */
export function portsFromLogs(text) {
  const out = new Set();
  for (const line of String(text || '').split(/\r?\n/)) {
    if (!/(listen|running|started|serving|available|local:|ready on|server)/i.test(line)) continue;
    for (const m of line.matchAll(/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]|port|PORT)[\s:=]*(\d{2,5})\b/g)) {
      const n = Number(m[1]);
      if (n >= 80 && n < 65536) out.add(n);
    }
  }
  return [...out];
}

/** Ports that must never be mistaken for this preview (Builder itself + other previews). */
function foreignPorts(ownSlug) {
  const set = new Set([Number(process.env.PORT || 8080)]);
  for (const [k, st] of processes) {
    if (k === ownSlug) continue;
    for (const p of st.ownedPorts || []) set.add(p);
  }
  return set;
}

async function waitForReady(state, port, timeoutSec) {
  const deadline = Date.now() + Math.max(5, Number(timeoutSec || 20)) * 1000;
  let lastProbe = 'The app did not answer yet.';
  while (Date.now() < deadline) {
    if (state.spawnError) {
      const missing = state.spawnError.code === 'ENOENT';
      return { ok: false, code: missing ? 'TOOLCHAIN_MISSING' : 'PROCESS_EXITED', error: String(state.spawnError.message).slice(0, 300) };
    }
    const logs = `${state.stderr}\n${state.stdout}`;
    if (state.exit) {
      const errLine = (logs.match(/^.*\b(?:Error|error)\b.*$/m) || [''])[0].trim().slice(0, 300);
      const tail = errLine || clip(logs, 400).trim();
      const conflict = /EADDRINUSE|address already in use/i.test(logs);
      const classified = classifyFailure(conflict ? 'PORT_CONFLICT' : 'PROCESS_EXITED', logs);
      return { ok: false, code: classified.code, error: `The app stopped with exit code ${state.exit.code}. ${tail}`.trim() };
    }
    if (/EADDRINUSE|address already in use/i.test(logs)) {
      return { ok: false, code: 'PORT_CONFLICT', error: 'Port already in use.' };
    }
    const foreign = foreignPorts(state.slug);
    const candidates = [port, ...portsFromLogs(logs).filter((p) => p !== port && !foreign.has(p))];
    for (const p of candidates) {
      const r = await probeHttp(p, ['/', '/health', '/__preview_health'], 1200);
      if (r.ok) return { ok: true, port: p, status: r.status };
      lastProbe = r.error || lastProbe;
    }
    await sleep(250);
  }
  return { ok: false, code: 'STARTUP_TIMEOUT', error: `${lastProbe} (waited ${timeoutSec}s)` };
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

function httpGet(url, timeoutMs = 1500) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { timeout: timeoutMs, headers: { accept: 'text/html,*/*' } }, (res) => {
      res.resume();
      resolve({ status: res.statusCode || 0 });
    });
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
    req.on('error', (err) => reject(err));
  });
}

/** Any HTTP answer below 500 on one of the probe paths counts as "alive". */
export async function probeHttp(port, paths = ['/'], timeoutMs = 1500) {
  let last = 'No answer.';
  for (const p of paths) {
    try {
      const r = await httpGet(`http://127.0.0.1:${port}${p}`, timeoutMs);
      if (r.status && r.status < 500) return { ok: true, status: r.status, path: p };
      last = `HTTP ${r.status} on ${p}`;
    } catch (err) {
      const code = err?.code || err?.cause?.code;
      last = code === 'ECONNREFUSED' ? 'Port is not open yet.' : String(err.message || err);
    }
  }
  return { ok: false, error: last };
}

export async function waitForHttp(port, timeoutSec) {
  const deadline = Date.now() + Math.max(3, Number(timeoutSec || 15)) * 1000;
  let last = 'Preview did not respond.';
  while (Date.now() < deadline) {
    const r = await probeHttp(port, ['/health', '/', '/index.html'], 1500);
    if (r.ok) return { ok: true };
    last = r.error;
    await sleep(200);
  }
  return { ok: false, error: last };
}

// ---------------------------------------------------------------------------
// Static server
// ---------------------------------------------------------------------------

export function createStaticServer(rootDir, slugName) {
  const root = path.resolve(rootDir);
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      if (url.pathname === '/__preview_health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, slug: slugName }));
        return;
      }
      let rel = decodeURIComponent(url.pathname);
      if (rel.endsWith('/')) rel += 'index.html';
      const filePath = path.resolve(root, `.${rel}`);
      if (filePath !== root && !filePath.startsWith(root + path.sep)) {
        res.writeHead(403); res.end('Forbidden'); return;
      }
      let data = await fs.readFile(filePath).catch(() => null);
      let servedPath = filePath;
      if (!data) {
        // SPA fallback ONLY for page navigations — a missing .js/.css/.png must stay a real 404
        const wantsPage = !path.extname(rel) && /text\/html|\*\/\*/.test(String(req.headers.accept || '*/*'));
        const index = wantsPage ? await fs.readFile(path.join(root, 'index.html')).catch(() => null) : null;
        if (!index) { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('Not found'); return; }
        data = index; servedPath = path.join(root, 'index.html');
      }
      const type = MIME[path.extname(servedPath).toLowerCase()] || 'application/octet-stream';
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store', 'Content-Length': data.length });
      res.end(req.method === 'HEAD' ? undefined : data);
    } catch (err) {
      res.writeHead(500); res.end(String(err?.message || err));
    }
  });
}

function createHybridGatewayServer(rootDir, backendPort, slugName) {
  const root = path.resolve(rootDir);
  const proxyToBackend = (req, res) => {
    const up = http.request({
      hostname: '127.0.0.1',
      port: backendPort,
      path: req.url || '/',
      method: req.method,
      headers: { ...req.headers, host: `127.0.0.1:${backendPort}` },
    }, (upRes) => {
      res.writeHead(upRes.statusCode || 502, upRes.headers);
      upRes.pipe(res);
    });
    up.on('error', (err) => {
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: `Backend unreachable: ${err?.message || err}` }));
      }
    });
    req.pipe(up);
  };

  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const p = url.pathname;
      if (p === '/__preview_health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, slug: slugName, gateway: true, backendPort }));
        return;
      }
      if (
        p === '/health'
        || p === '/api'
        || p.startsWith('/api/')
        || p.startsWith('/auth/')
        || p.startsWith('/graphql')
        || p.startsWith('/socket.io')
        || (req.method !== 'GET' && req.method !== 'HEAD')
      ) {
        return proxyToBackend(req, res);
      }
      let rel = decodeURIComponent(p);
      if (rel.endsWith('/')) rel += 'index.html';
      const filePath = path.resolve(root, `.${rel}`);
      if (filePath !== root && !filePath.startsWith(root + path.sep)) {
        res.writeHead(403); res.end('Forbidden'); return;
      }
      let data = await fs.readFile(filePath).catch(() => null);
      let servedPath = filePath;
      if (!data) {
        const wantsPage = !path.extname(rel) && /text\/html|\*\/\*/.test(String(req.headers.accept || '*/*'));
        const index = wantsPage ? await fs.readFile(path.join(root, 'index.html')).catch(() => null) : null;
        if (!index) return proxyToBackend(req, res);
        data = index; servedPath = path.join(root, 'index.html');
      }
      const type = MIME[path.extname(servedPath).toLowerCase()] || 'application/octet-stream';
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store', 'Content-Length': data.length });
      res.end(req.method === 'HEAD' ? undefined : data);
    } catch (err) {
      if (!res.headersSent) { res.writeHead(500); res.end(String(err?.message || err)); }
    }
  });
}

function listen(server, port) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
}

export async function resolvePublicDir(sourcePath) {
  const candidates = ['', 'public', 'dist', 'build', 'out', 'www', 'static', 'client/dist', 'frontend/dist', 'web/dist'];
  for (const c of candidates) {
    const dir = path.join(sourcePath, c);
    if (await exists(path.join(dir, 'index.html'))) return c ? dir : sourcePath;
  }
  return null;
}

async function checkInternet() {
  const url = 'https://example.com/';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const response = await fetch(url, { method: 'HEAD', signal: controller.signal, redirect: 'manual' });
    return { ok: response.status > 0, url, status: response.status };
  } catch (err) {
    return { ok: false, url, error: String(err?.message || err).slice(0, 240) };
  } finally {
    clearTimeout(timer);
  }
}

function dedupePreviewWarnings(list = []) {
  const out = [];
  const seen = new Set();
  for (const w of list) {
    if (!w) continue;
    const key = typeof w === 'object' ? `${w.code || ''}:${w.key || ''}:${w.en || ''}` : String(w);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(w);
  }
  return out;
}

function slug(value) {
  return String(value || 'app').toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 50) || 'app';
}
function clip(value, n = 12000) {
  return String(value || '').slice(-n);
}

export default NativePreview;
