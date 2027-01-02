import { call as clientCall, callJson as clientCallJson, deadlineMs, interpretJsonAnswer } from './client.js';
import { GeminiProvider } from './providers/gemini.js';
import { DeepSeekProvider } from './providers/deepseek.js';
import { extractJson, normalizeAIResponse, normalizeArray } from '../utils/validate.js';
import { uuid } from '../utils/ids.js';
import { pickRoles, recordTrust, reviewPrompt, scoreOf } from './council.js';
import { applyTaskContextToSystem, appendTaskEvent, getActiveTaskContext } from '../agent/task-context.js';
import { AIProviderHub } from './hub/hub.js';
import { getUsageContext, runWithUsageContext } from './usage-context.js';
import { JobTokenBudgetStore } from './job-token-budget.js';

export const SAFE_CHANGE_RULES = {
  CODING: `[ACTION: SAFE BUILD — MANDATORY]
Preserve the requested product behavior and existing project structure when present. Inspect first. Make the smallest necessary implementation. Do not remove working features or rewrite unrelated code. Protect secrets, credentials, wallet data, host/Docker access and system files. Validate build → start → health → functional test before claiming success.`,
  DEBUGGING: `[ACTION: SAFE REPAIR — MANDATORY]
Inspect evidence and identify the root cause before editing. Change only affected files and only what is required. Preserve working features, behavior, architecture, UI flow, configuration and data. Never weaken security, disable tests, hide errors, expose secrets, or change host/Docker/system access. If evidence is insufficient or the fix is risky, stop and explain. Validate and roll back if verification becomes worse.`,
  SECURITY: `[ACTION: SAFE SECURITY CHANGE — MANDATORY]
Inspect and verify the finding first. Fix only the confirmed security issue with the smallest targeted change. Preserve unrelated behavior. Never expose secrets or weaken security controls. Re-scan and test after the change. If the finding or safe fix is uncertain, do not edit.`,
  CODE_REVIEW: `[ACTION: INSPECT ONLY — MANDATORY]
Review evidence and report findings only. Do not modify files, remove features, or propose success as if changes were applied.`,
};

function actionRule(task) {
  return SAFE_CHANGE_RULES[task] || '';
}

function createBudgetGuard({ missionStore, jobBudgetStore, missionId, jobId }) {
  if (!missionId && !jobId) return null;
  const stores = [];
  if (missionId && missionStore?.reserveAiTokens) {
    stores.push({
      reserve: (reservation) => missionStore.reserveAiTokens(missionId, reservation),
      settle: (reservationId, result) => missionStore.settleAiTokens(missionId, reservationId, result),
      release: (reservationId, options) => missionStore.releaseAiTokens(missionId, reservationId, options),
    });
  }
  if (jobId && jobBudgetStore) {
    stores.push({
      reserve: (reservation) => jobBudgetStore.reserveAiTokens({ ...reservation, jobId }),
      settle: (reservationId, result) => jobBudgetStore.settleAiTokens(jobId, reservationId, result),
      release: (reservationId, options) => jobBudgetStore.releaseAiTokens(jobId, reservationId, options),
    });
  }
  if (missionId && !missionStore?.reserveAiTokens) {
    throw Object.assign(new Error('Persistent AI mission token budget is unavailable.'), { code: 'MISSION_BUDGET_UNAVAILABLE', noFallback: true });
  }
  if (jobId && !jobBudgetStore) {
    throw Object.assign(new Error('Persistent AI job token budget is unavailable.'), { code: 'JOB_BUDGET_UNAVAILABLE', noFallback: true });
  }
  if (!stores.length) return null;

  return {
    reserve(request) {
      const text = `${request.system || ''}\n${request.prompt || ''}\n${JSON.stringify(request.messages || [])}`;
      const toolsText = JSON.stringify(request.tools || []);
      const textBytes = Buffer.byteLength(text, 'utf8') + Buffer.byteLength(toolsText, 'utf8');
      const inputTokens = Math.max(
        1,
        Math.ceil(textBytes / 4) + 128,
        Array.isArray(request.images) && request.images.length ? 32_768 : 0,
      );
      const requestedOutputTokens = Math.max(1, Number(request.maxTokens) || (request.hasTools || request.json ? 8192 : 4096));
      const reservationId = uuid();
      const reservationArgs = {
        reservationId,
        estimatedInputTokens: inputTokens,
        requestedOutputTokens,
        jobId: jobId || null,
      };
      const reservations = [];
      let maxOutputTokens = requestedOutputTokens;
      try {
        for (const store of stores) {
          const reservation = store.reserve(reservationArgs);
          if (!reservation?.ok) {
            throw Object.assign(new Error(reservation?.reason || 'AI token budget exhausted.'), {
              code: reservation?.code || 'BUDGET_TOKENS',
              noFallback: true,
              budgetBlocked: true,
            });
          }
          reservations.push({ store, result: reservation });
          maxOutputTokens = Math.min(maxOutputTokens, Number(reservation.maxOutputTokens ?? maxOutputTokens));
        }
      } catch (error) {
        for (const acquired of reservations) acquired.store.release(acquired.result.reservationId);
        throw error;
      }
      return { reservationId, reservations, maxOutputTokens };
    },
    settle(reservation, result) {
      const usage = result?.usage || {};
      const promptTokens = Number(usage.promptTokens ?? usage.prompt_tokens);
      const completionTokens = Number(usage.completionTokens ?? usage.completion_tokens);
      const tokenValue = result?.tokens ?? usage.totalTokens ?? usage.total_tokens
        ?? (Number.isFinite(promptTokens) && Number.isFinite(completionTokens) ? promptTokens + completionTokens : null);
      const usageSource = tokenValue != null && usage.source !== 'unknown'
        ? (usage.source || 'provider')
        : 'unknown';
      for (const acquired of reservation.reservations) {
        acquired.store.settle(acquired.result.reservationId, { providerTokens: tokenValue, usageSource });
      }
    },
    fail(reservation, error) {
      const status = Number(error?.status || error?.statusCode || 0);
      const code = String(error?.code || '').toUpperCase();
      const name = String(error?.name || '');
      const knownNoUsage = [400, 401, 402, 403, 404, 408, 410, 413, 422, 429, 500, 502, 503, 504, 529].includes(status)
        || [
          'AI_NO_KEY', 'AI_AUTH', 'AI_TOOL_CALLING_UNAVAILABLE', 'AI_TIMEOUT', 'AI_RATE_LIMIT', 'AI_QUOTA',
          'AI_UNAVAILABLE', 'AI_MODEL_UNAVAILABLE', 'RATE_LIMITED', 'QUOTA_EXHAUSTED', 'FREE_DAILY_LIMIT',
          'EMPTY_OUTPUT', 'TOOL_GENERATION_FAILED', 'TOOL_PROTOCOL_ERROR', 'MODEL_TOOL_CALLING_UNSUPPORTED',
          'MODEL_INCOMPATIBLE', 'MODEL_OR_ENDPOINT_UNAVAILABLE', 'PROVIDER_TEMPORARY_ERROR', 'NETWORK_ERROR',
          'TIMEOUT', 'CONTEXT_OVERFLOW', 'ETIMEDOUT', 'ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN',
          'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT',
        ].includes(code)
        || ['AbortError', 'TimeoutError'].includes(name);
      for (const acquired of reservation.reservations) {
        if (knownNoUsage) acquired.store.release(acquired.result.reservationId, { accountCall: true });
        else acquired.store.settle(acquired.result.reservationId, { usageSource: 'unknown' });
      }
    },
  };
}

const TASK_PREFERENCE = {
  // 1.8.13: product work prefers stronger models when the hub uses task complexity
  IDEA_ANALYSIS: 'strong', PRODUCT_PLANNING: 'strong', ARCHITECTURE: 'strong', CODING: 'strong',
  CODE_REVIEW: 'fast', DEBUGGING: 'strong', SECURITY: 'fast', TEST_GENERATION: 'fast',
  DOCUMENTATION: 'fast', RELEASE_NOTES: 'fast', USER_CHAT: 'fast',
  PANEL_BRIEF: 'strong', PANEL_PROPOSAL: 'strong', PANEL_PLANNING: 'strong',
  PANEL_RECON: 'fast', PANEL_EVAL: 'fast', PANEL_CHAT: 'fast',
};
export { TASK_PREFERENCE };


export class AIGateway {
  /** Preferred single entry (1.8.1+) */
  call(opts) { return clientCall(this, opts); }
  callJson(opts) { return clientCallJson(this, opts); }

  constructor({ cfg, db, log, missionStore = null }) {
    this.cfg = cfg; this.db = db; this.log = log;
    this.missionStore = missionStore || null;
    this.jobBudgetStore = db ? new JobTokenBudgetStore({ db }) : null;
    this.refresh();
  }

  refresh() {
    this.gemini = new GeminiProvider({ apiKey: this.cfg.ai.geminiKey, model: this.cfg.ai.geminiModel, db: this.db, log: this.log });
    this.deepseek = new DeepSeekProvider({ apiKey: this.cfg.ai.deepseekKey, model: this.cfg.ai.deepseekModel });
    this.hub = new AIProviderHub({ cfg: this.cfg, db: this.db, log: this.log });
  }

  startDailyModelRefresh(opts) {
    this.hub?.startDailyRefresh?.(opts);
  }

  status() {
    const roles = pickRoles(this.cfg, this.db, this.hub);
    const hub = this.hub?.publicState?.() || { connections: [] };
    const rawConnections = this.hub?.state?.()?.connections || [];
    const hasHubKey = rawConnections.some((c) => c && c.status !== 'INVALID' && Boolean(this.hub?.key?.(c)));
    return {
      primary: this.cfg.ai.provider,
      mode: this.cfg.ai.mode || 'single',
      routing: hub.mode || 'AUTO',
      gemini: this.gemini.configured(),
      deepseek: this.deepseek.configured(),
      configured: this.gemini.configured() || this.deepseek.configured() || hasHubKey,
      geminiModel: this.gemini.getStickyModel() || this.cfg.ai.geminiModel || null,
      hub,
      trust: {
        deepseek: scoreOf(roles.trust.deepseek),
        gemini: scoreOf(roles.trust.gemini),
      },
      builder: roles.builder,
      reviewer: roles.reviewer,
    };
  }

  async discoverGemini(force = false) {
    const result = await this.gemini.discover({ force });
    this.cfg.ai.geminiModel = result.model;
    return result;
  }

  pickOrder(images = []) {
    if (images?.length && this.gemini.configured()) return ['gemini', 'deepseek'];
    return this.cfg.ai.provider === 'gemini' ? ['gemini', 'deepseek'] : ['deepseek', 'gemini'];
  }

  providerByName(name) { return name === 'deepseek' ? this.deepseek : this.gemini; }

  async complete({ task, prompt, system, messages = null, json = false, projectId = null, sessionKey = '', images = [], tools = null, toolChoice = null, requireTools = undefined, modelRef = '', explicitModel = false, signal = null, timeoutMs = 0, cancelSignal = null, preferredTier = 'auto', preferStrongModel = false, allowModelEscalation = true, lockModel = null, cooldownProviders = [], avoidModels = [], maxTokens = 0, maxContextTokens = 0, missionId = null, jobId = null }) {
    const aiRequestId = uuid();
    const usageContext = getUsageContext();
    signal = signal || usageContext.signal || null;
    cancelSignal = cancelSignal || usageContext.signal || null;
    const activeMissionId = missionId || usageContext.missionId || null;
    const activeJobId = jobId || usageContext.jobId || null;
    return runWithUsageContext({ aiRequestId, ...(projectId ? { projectId } : {}), ...(activeMissionId ? { missionId: activeMissionId } : {}), ...(activeJobId ? { jobId: activeJobId } : {}) }, async () => {
      const rule = actionRule(task);
      const systemWithTask = applyTaskContextToSystem(system || '');
      const safeSystem = rule ? `${systemWithTask}\n\n${rule}`.trim() : systemWithTask.trim();
      const safePrompt = (prompt || '').trim();
      const budgetGuard = createBudgetGuard({
        missionStore: this.missionStore,
        jobBudgetStore: this.jobBudgetStore,
        missionId: activeMissionId,
        jobId: activeJobId,
      });
      // Single plane: Provider Hub first (handles all automatic model & tool-calling selection).
      let routed;
      const callStarted = Date.now();
      try {
        routed = await this.hub.execute({ task, prompt: safePrompt, system: safeSystem, messages, json, projectId: projectId || '', sessionKey: sessionKey || projectId || '', images, tools, toolChoice, requireTools, modelRef, explicitModel, signal, timeoutMs, cancelSignal, preferredTier, preferStrongModel, allowModelEscalation, lockModel, cooldownProviders, avoidModels, maxTokens, ...(maxContextTokens > 0 ? { maxContextTokens } : {}), budgetGuard });
      } catch (err) {
        routed = (budgetGuard || requireTools || err?.noFallback || err?.code === 'AI_TOOL_CALLING_UNAVAILABLE' || err?.code === 'AI_LOCKED_MODEL_EXHAUSTED' || err?.code === 'AI_LOCKED_MODEL_FAILED')
          ? null
          : await this.legacySafetyNet(err, { prompt: safePrompt, system: safeSystem, messages, json, images, tools, toolChoice, modelRef: explicitModel ? (modelRef || 'explicit') : modelRef, signal, timeoutMs, cancelSignal, cooldownProviders });
        if (!routed) {
          const firstFail = Array.isArray(err?.providerFailures) && err.providerFailures[0] ? err.providerFailures[0] : null;
          const lockedParts = typeof err?.lockedModel === 'string' && err.lockedModel.includes(':') ? err.lockedModel.split(':') : null;
          const honestProvider = firstFail?.provider || err?.provider || (lockedParts ? lockedParts[0] : null) || 'hub';
          const honestModel = firstFail?.model
            || err?.lockedModelName
            || (lockedParts ? lockedParts.slice(1).join(':') : null)
            || modelRef
            || (err?.code === 'AI_WEAK_MODEL_BLOCKED' ? 'weak-blocked' : (err?.code === 'AI_QUOTA' ? 'quota-exhausted' : 'auto'));
          this.record({
            projectId,
            task,
            provider: honestProvider,
            model: honestModel,
            success: 0,
            durationMs: Date.now() - callStarted,
            tokens: 0,
            error: String(err?.code || firstFail?.code || 'AI_ERROR') + ': ' + String(err?.message || '').slice(0, 300),
            requestId: aiRequestId,
            missionId: activeMissionId,
            jobId: activeJobId,
            accountMissionUsage: !budgetGuard,
          });
          if (err && typeof err === 'object' && !err.origin && !err.budgetBlocked) err.origin = 'provider';
          throw err;
        }
      }
      const requestedModel = String(routed.requestedModel || routed.model || (typeof modelRef === 'string' ? modelRef : '') || '').trim();
      const responseModel = routed.responseModel ? String(routed.responseModel).trim() : null;
      const modelMismatch = isModelResponseMismatch(requestedModel, responseModel);
      if (modelMismatch) {
        this.log?.warn?.('AI response model differs from requested model', {
          aiRequestId,
          provider: routed.provider,
          requestedModel,
          responseModel,
        });
      }
      routed.aiRequestId = aiRequestId;
      routed.requestedModel = requestedModel || routed.model || null;
      if (responseModel) routed.responseModel = responseModel;
      routed.modelMismatch = modelMismatch;
      this.record({
        projectId,
        task,
        provider: routed.provider,
        model: routed.model,
        success: 1,
        durationMs: routed.durationMs,
        tokens: routed.tokens,
        error: null,
        requestId: aiRequestId,
        missionId: activeMissionId,
        jobId: activeJobId,
        accountMissionUsage: !budgetGuard,
      });
      if (getActiveTaskContext()) {
        appendTaskEvent({
          type: 'ai_complete',
          task,
          provider: routed.provider,
          model: routed.model,
          ...(responseModel ? { responseModel } : {}),
          ...(modelMismatch ? { modelMismatch: true } : {}),
          aiRequestId,
          summary: `AI ${task || 'call'} via ${routed.provider || 'provider'} (${routed.model || 'model'})`,
          ok: true,
        });
      }
      return routed;
    });
  }

  /** Canonical streaming entry; routing policy and cancellation remain in the Provider Hub. */
  async *stream(opts = {}) {
    if (!this.hub?.stream) throw Object.assign(new Error('Provider streaming is unavailable.'), { code: 'STREAM_UNAVAILABLE' });
    const usageContext = getUsageContext();
    const signals = [opts.signal, usageContext.signal]
      .filter((signal) => signal && typeof signal.addEventListener === 'function');
    const signal = signals.length > 1 ? AbortSignal.any(signals) : (signals[0] || null);
    const activeMissionId = opts.missionId || usageContext.missionId || null;
    const activeJobId = opts.jobId || usageContext.jobId || null;
    const budgetGuard = createBudgetGuard({
      missionStore: this.missionStore,
      jobBudgetStore: this.jobBudgetStore,
      missionId: activeMissionId,
      jobId: activeJobId,
    });
    yield* this.hub.stream({ ...opts, signal, budgetGuard });
  }

  /** One extra attempt on a configured legacy provider that the hub did not try (AUTO mode only). */
  async legacySafetyNet(err, { prompt, system, messages = null, json, images, tools = null, toolChoice = null, modelRef, signal, timeoutMs, cancelSignal, cooldownProviders = [] }) {
    try {
      if (modelRef || err?.code === 'AI_CANCELLED' || signal?.aborted || cancelSignal?.aborted) return null;
      if ((this.hub?.selectedModels?.() || []).length) return null; // the user chose a model: respect the lock
      const tried = String((err?.providerErrors || []).join(' ') + ' ' + String(err?.message || '')).toLowerCase();
      const preferred = String(this.cfg?.ai?.provider || '').toLowerCase();
      const skipped = new Set((Array.isArray(cooldownProviders) ? cooldownProviders : []).map((v) => String(v).toLowerCase()));
      for (const failure of (err?.providerFailures || [])) if (failure?.provider) skipped.add(String(failure.provider).toLowerCase());
      const candidates = [['gemini', this.gemini], ['deepseek', this.deepseek]]
        .sort((a, b) => (a[0] === preferred ? 1 : 0) - (b[0] === preferred ? 1 : 0));
      const hubState = this.hub?.state?.() || {};
      const hubConns = Array.isArray(hubState.connections) ? hubState.connections : [];
      const prefProv = String(hubState.preferredProvider || '').trim().toLowerCase();
      const allowCross = Boolean(hubState.allowCrossProvider);
      if (prefProv && !allowCross) return null; // Never cross out of locked provider scope
      const freeOnly = Boolean(hubState.freeOnly);
      const provFreeMap = hubState.providerFreeMode && typeof hubState.providerFreeMode === 'object' ? hubState.providerFreeMode : {};
      for (const [name, provider] of candidates) {
        if (!provider?.apiKey || tried.includes(name) || skipped.has(name)) continue;
        const provFree = Boolean(freeOnly || provFreeMap[name]);
        if (provFree && name === 'deepseek') continue;
        if (provFree && name === 'gemini' && /pro/i.test(String(provider.model || this.cfg?.ai?.geminiModel || ''))) continue;
        const conn = hubConns.find((c) => String(c?.provider || '').toLowerCase() === name);
        if (conn && (conn.status === 'INVALID' || conn.healthState === 'AUTH_ERROR')) continue;
        if (this.hub?.pacer) {
          await this.hub.pacer.waitTurn({ key: name, signal: cancelSignal || signal });
        }
        try {
          const res = await provider.complete({ prompt, system, ...(Array.isArray(messages) && messages.length ? { messages } : {}), json, images, tools, toolChoice, signal, timeoutMs });
          this.hub?.pacer?.noteSuccess(name);
          return res;
        } catch (provErr) {
          if (provErr?.status === 429 || /rate[ -]?limit/i.test(String(provErr?.message || ''))) {
            this.hub?.pacer?.noteRateLimit(name, provErr);
          }
          throw provErr;
        }
      }
    } catch { /* fall through to the original hub error */ }
    return null;
  }

  /**
   * JSON entry point. 1.8.9: the unified client (client.js) now owns parsing (Response Doctor), caller-schema
   * validation and the single targeted correction retry. When the user explicitly selected TWO models for a
   * code task, the builder + reviewer pair path (documented feature) is used again.
   */
  async completeJson(opts) {
    const selected = this.hub?.selectedModels?.() || [];
    if (!opts?.explicitModel && selected.length >= 2 && ['CODING', 'DEBUGGING', 'CODE_REVIEW'].includes(opts?.task)) {
      return this.completeSelectedPair(opts, selected.slice(0, 2));
    }
    return clientCallJson(this, { ...opts, output: 'json' });
  }

  async completeSelectedPair(opts, pair) {
    const pairTimeout = deadlineMs('json', opts.task);
    const draft = await this.complete({ ...opts, json: true, modelRef: pair[0], timeoutMs: pairTimeout });
    let norm = interpretJsonAnswer(draft, null);
    let parsed = norm.ok ? norm.value : null;
    if (!parsed || (opts.validateJson && !opts.validateJson(parsed))) {
      // One strict retry on the builder model before failing the pair path
      try {
        const strictPrompt = `${opts.prompt}\n\nJSON OUTPUT CONTRACT: return exactly one valid JSON object. No markdown.`;
        const retry = await this.complete({ ...opts, json: true, modelRef: pair[0], prompt: strictPrompt, timeoutMs: pairTimeout });
        norm = interpretJsonAnswer(retry, null);
        parsed = norm.ok ? norm.value : null;
        if (parsed && (!opts.validateJson || opts.validateJson(parsed))) {
          Object.assign(draft, retry);
        }
      } catch { /* keep original failure path */ }
    }
    if (!parsed || (opts.validateJson && !opts.validateJson(parsed))) {
      throw Object.assign(
        new Error(`AI response format was invalid. ${draft.provider || 'Builder'} did not return the required JSON contract. No files were changed.`),
        { code: 'AI_RESPONSE_MALFORMED', provider: draft.provider || null, recoverable: true }
      );
    }
    const reviewPromptText = reviewPrompt(opts.task, parsed);
    try {
      const review = await this.complete({ task: 'CODE_REVIEW', prompt: reviewPromptText, json: true, modelRef: pair[1], projectId: opts.projectId });
      const reviewJson = extractJson(review.text);
      if (!reviewJson) throw new Error('Reviewer returned invalid JSON.');
      return { ...draft, json: parsed, council: { builder: draft.provider, reviewer: review.provider, review: reviewJson } };
    } catch (err) {
      this.log.warn('Selected reviewer failed; preserving verified builder result', { error: err.message });
      return { ...draft, json: parsed, council: { builder: draft.provider, reviewer: null, review: { accept: true, score: 80, issues: ['Reviewer unavailable'], reason: 'Builder result preserved because the selected reviewer could not complete.' }, reviewerError: String(err.message || err).slice(0, 180) } };
    }
  }

  async completeCouncil(opts) {
    const original = this.hub.state();
    const providers = (original.connections || []).filter((c) => c.status === 'VERIFIED').map((c) => c.provider);
    const firstProvider = original.preferredProvider !== 'AUTO' ? original.preferredProvider : providers[0];
    if (!firstProvider) return this.complete({ ...opts, json: true }).then((r) => ({ ...r, json: extractJson(r.text) }));
    const draft = await this.complete({ ...opts, json: true, prompt: `${opts.prompt}\n\nCouncil draft: return JSON only.` });
    const parsed = extractJson(draft.text);
    if (!parsed || (opts.validateJson && !opts.validateJson(parsed))) throw Object.assign(new Error('Builder returned invalid JSON contract'), { code: 'AI_RESPONSE_MALFORMED', recoverable: true });
    return { ...draft, json: parsed, council: { builder: draft.provider, reviewer: null, review: { accept: true, score: 80, issues: [], reason: 'Provider Hub handled the request.' } } };
  }

  setMissionStore(store) {
    this.missionStore = store || null;
  }

  /**
   * Persist one AI call. Idempotent when requestId is supplied.
   * Rolls tokens into the active mission when missionId is known (opts or usage context).
   */
  record({
    projectId,
    task,
    provider,
    model,
    success,
    durationMs,
    tokens,
    error,
    requestId = null,
    missionId = null,
    jobId = null,
    promptTokens = null,
    completionTokens = null,
    usageSource = null,
    accountMissionUsage = true,
  } = {}) {
    const ctx = getUsageContext();
    const mid = missionId || ctx.missionId || null;
    const jid = jobId || ctx.jobId || null;
    const rid = requestId || uuid();
    let total = tokens;
    const pt = promptTokens != null ? Number(promptTokens) : null;
    const ct = completionTokens != null ? Number(completionTokens) : null;
    if ((total == null || total === 0) && (pt || ct)) total = (pt || 0) + (ct || 0);
    total = total != null && Number.isFinite(Number(total)) ? Math.max(0, Math.round(Number(total))) : null;
    // Never invent tokens — null means unknown
    let source = usageSource || (total != null && total > 0 ? 'provider_or_meter' : 'unknown');
    if (total == null) source = 'unknown';
    try {
      // Idempotent: skip if request id already recorded
      if (requestId) {
        const exists = this.db.get?.('SELECT id FROM ai_requests WHERE id = ?', rid);
        if (exists) return { id: rid, deduped: true };
      }
      this.db.run(
        `INSERT INTO ai_requests(id,project_id,task,provider,model,success,duration_ms,tokens,error,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)`,
        rid,
        projectId || ctx.projectId || null,
        task,
        provider,
        model,
        success ? 1 : 0,
        durationMs || 0,
        total,
        error
          ? String(error).slice(0, 500)
          : (source !== 'unknown' || mid || jid
            ? JSON.stringify({ usageSource: source, missionId: mid, jobId: jid, promptTokens: pt, completionTokens: ct }).slice(0, 500)
            : null),
        new Date().toISOString(),
      );
      if (ctx.jobUsage && typeof ctx.jobUsage === 'object') {
        const seenIds = ctx.jobUsage._seen;
        if (!seenIds || !seenIds.has(rid)) {
          if (seenIds) seenIds.add(rid);
          ctx.jobUsage.aiCalls = (Number(ctx.jobUsage.aiCalls) || 0) + 1;
          ctx.jobUsage.tokensUsed = (Number(ctx.jobUsage.tokensUsed) || 0) + Number(total || 0);
        }
      }
    } catch (e) {
      this.log.warn('Failed to record AI request', { error: e.message });
      return { id: rid, error: e.message };
    }
    // Roll into mission budget when possible (idempotent path uses request id in accountedRequestIds)
    try {
      if (accountMissionUsage && mid && this.missionStore?.bumpAiCall) {
        const m = this.missionStore.getMission?.(mid);
        const seen = Array.isArray(m?.usage?.accountedRequestIds) ? m.usage.accountedRequestIds : [];
        if (!seen.includes(rid)) {
          this.missionStore.bumpAiCall(mid, 1, { tokens: total || 0, durationMs: durationMs || 0 });
          const m2 = this.missionStore.getMission?.(mid);
          if (m2 && this.missionStore.updateMission) {
            const u = { ...(m2.usage || {}), accountedRequestIds: [...seen.slice(-199), rid] };
            this.missionStore.updateMission(mid, { usage: u });
          }
        }
      }
    } catch (e) {
      this.log?.warn?.('Failed to bump mission AI usage', { error: e.message, missionId: mid });
    }
    return { id: rid, missionId: mid, tokens: total, usageSource: source };
  }
}


function isModelResponseMismatch(requested, responseModel) {
  if (!requested || !responseModel) return false;
  const normalize = (value) => String(value).trim().toLowerCase()
    .replace(/^models\//, '')
    // Remove only known provider-qualified prefixes. A suffix such as :free is
    // part of OpenRouter's routing label and must not be mistaken for a prefix.
    .replace(/^(?:openrouter|gemini|google|anthropic|openai|deepseek|groq|mistral|ollama|custom):/, '')
    .replace(/:free$/i, '');
  const req = normalize(requested);
  const res = normalize(responseModel);
  if (!req || !res || req === 'auto' || req === 'openrouter/auto' || req === 'openrouter/free') return false;
  if (req === res || res.startsWith(`${req}-`) || res.startsWith(`${req}@`)) return false;
  const reqLeaf = req.split('/').pop();
  const resLeaf = res.split('/').pop();
  if (reqLeaf && resLeaf && (reqLeaf === resLeaf || resLeaf.startsWith(`${reqLeaf}-`))) return false;
  return true;
}

function transientAiError(err) {
  const message = String(err?.message || err || '');
  return /HTTP (408|409|425|429|500|502|503|504)\b|timeout|timed out|fetch failed|ECONNRESET|ECONNREFUSED|ENOTFOUND|UNAVAILABLE|overloaded|temporar/i.test(message);
}
