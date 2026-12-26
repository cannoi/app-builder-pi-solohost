import { PROVIDER_CATALOG, FULL_PROVIDER_CATALOG, BEST_PICKS, CATALOG_ATTRIBUTION, catalogEntry, taskComplexity } from './catalog.js';
import { OpenAICompatProvider, preferAutoModel, normalizeBaseUrl } from './openai-compat.js';
import { GeminiProvider, GEMINI_MODEL_CANDIDATES } from '../providers/gemini.js';
import { DeepSeekProvider } from '../providers/deepseek.js';
import { classifyProviderError, isTransient } from './errors.js';
import { maskKey } from '../../utils/mask.js';
import { CredentialVault } from './credentials.js';
import { AIProviderPacer, pacerKeyForConnection } from './pacer.js';
import { validateBaseUrl, isPersonalAiHubEndpoint } from './url-guard.js';
import { mapLegacyConnectionStatus, mapErrorToHealthState, mapPricingTier, isPaidTier, healthBadgeMeta } from './health-status.js';
import { ProviderRateTracker, estimateTokensFromText, isPrivacyAllowed } from './rate-limiter.js';
import { mergeModelsWithSeed, inferFamily, probeModelCapabilities, isChatCapableModelId, isToolCallingModelId, modelSupportsTools } from './registry.js';
import { modelTier, modelTierRank, isAgentStrengthTask, isPlanningTask, isWeakCodingModel, isTierGapTooLarge, budgetNoticeForModel, compareModelsForTask, isLastResortModel, buildInterleavedRankedModels, AUTO_TIERS, normalizeAutoTier } from './model-strength.js';

export const COOLDOWN_QUOTA_MS = 15 * 60 * 1000;
export const COOLDOWN_TRANSIENT_MS = 10 * 60 * 1000;
export const COOLDOWN_FLASH_TEMP_MS = 90 * 1000;
export const MODEL_REFRESH_TTL_MS = 24 * 60 * 60 * 1000;
const CACHE_MS = MODEL_REFRESH_TTL_MS;
const AUTO_DISCOVER_COOLDOWN_MS = 5 * 60 * 1000;
const INTERACTIVE_TASKS = new Set(['USER_CHAT', 'PANEL_CHAT', 'PANEL_RECON', 'PANEL_EVAL']);
const PLANNING_FAST_TASKS = new Set(['PANEL_PLANNING', 'PANEL_BRIEF', 'PANEL_PROPOSAL', 'TEMPLATE_SELECTION']);
const TOOL_CALLING_TASKS = new Set(['AGENT_CREATE', 'AGENT_EDIT', 'AGENT_REPAIR', 'AGENT_LOOP', 'AGENT_EXPLORER', 'IMPROVE', 'CODING', 'DEBUGGING', 'ARCHITECTURE', 'SECURITY']);
const ROUTING_MODES = ['AUTO', 'MANUAL', 'TASK', 'COST_AWARE', 'QUALITY_AWARE'];

export class AIProviderHub {
  constructor({ cfg, db, log }) {
    this.cfg = cfg; this.db = db; this.log = log;
    this.vault = new CredentialVault(cfg.dataDir);
    this.pacer = new AIProviderPacer({ minGapMs: cfg?.ai?.minCallGapMs });
    this.rateTracker = new ProviderRateTracker();
    this._autoDiscoverAttemptedAt = new Map();
    this.migrateLegacy();
  }

  state() {
    const raw = this.db.setting('aiHub', {
      mode: 'SELECTED',
      routingMode: 'AUTO',
      autoTier: 'medium',
      allowPaidFallback: true,
      freeOnly: false,
      lockPreferredModel: false,
      allowSensitiveOnTrainingProviders: false,
      preferredProvider: '',
      preferredModel: '',
      preferredModels: [],
      taskRouting: {},
      budget: { dailyCalls: null, dailyTokens: null },
      catalogUpdateEnabled: false,
      connections: [],
    }) || { mode: 'SELECTED', routingMode: 'AUTO', autoTier: 'medium', allowPaidFallback: true, freeOnly: false, lockPreferredModel: false, preferredProvider: '', preferredModel: '', preferredModels: [], connections: [] };
    return normalizeHubState(raw);
  }

  save(next) { this.db.setSetting('aiHub', next); return next; }

  migrateLegacy() {
    const st = this.state();
    if (!Array.isArray(st.connections)) st.connections = [];
    const migrate = (id, key, model) => {
      if (!key || st.connections.some((c) => c.provider === id)) return;
      const ref = `${id}-legacy`;
      this.vault.set(ref, key);
      const entry = catalogEntry(id);
      st.connections.push({
        id: ref,
        provider: id,
        credentialRef: ref,
        baseUrl: entry?.baseUrl || '',
        status: 'UNVERIFIED',
        healthState: 'UNKNOWN',
        pricingTier: entry?.pricingTier || mapPricingTier(entry?.tier),
        privacyClass: entry?.privacyClass || 'STANDARD',
        keys: [{ ref, label: 'Default', addedAt: new Date().toISOString(), lastVerified: null, expiresAt: null, revoked: false, fail401Count: 0 }],
        models: model ? [{ id: model, family: inferFamily(model), verified: false }] : [],
        lastError: null,
        lastVerified: null,
        cacheAt: null,
      });
    };
    migrate('gemini', this.cfg.ai.geminiKey, this.cfg.ai.geminiModel);
    migrate('deepseek', this.cfg.ai.deepseekKey, this.cfg.ai.deepseekModel);
    let changed = false;
    for (const c of st.connections) {
      if (c.apiKey) {
        if (!c.credentialRef) { c.credentialRef = c.id; this.vault.set(c.credentialRef, c.apiKey); }
        delete c.apiKey;
        changed = true;
      }
      if (!Array.isArray(c.keys) && c.credentialRef) {
        c.keys = [{ ref: c.credentialRef, label: 'Default', addedAt: c.cacheAt || new Date().toISOString(), lastVerified: c.lastVerified || null, expiresAt: null, revoked: c.status === 'INVALID', fail401Count: 0 }];
        changed = true;
      }
      if (!c.healthState) {
        c.healthState = mapLegacyConnectionStatus(c);
        changed = true;
      }
    }
    if (!st.mode) st.mode = 'SELECTED';
    if (!st.routingMode) st.routingMode = 'AUTO';
    if (changed || st.connections.length) this.save(st);
    const secrets = this.db.setting('runtimeSecrets', null);
    if (secrets && typeof secrets === 'object') {
      let dirty = false;
      for (const k of ['GEMINI_API_KEY', 'GEMINI_MODEL', 'DEEPSEEK_API_KEY', 'DEEPSEEK_MODEL']) {
        if (k in secrets) { delete secrets[k]; dirty = true; }
      }
      if (dirty) this.db.setSetting('runtimeSecrets', secrets);
    }
  }

  key(conn) { return conn?.credentialRef ? this.vault.get(conn.credentialRef) : ''; }

  publicState() {
    const st = this.state();
    const vaultInfo = this.vault.storageInfo();
    return {
      mode: 'SELECTED',
      routingMode: st.routingMode || 'AUTO',
      autoTier: normalizeAutoTier(st.autoTier),
      autoTiers: AUTO_TIERS,
      allowPaidFallback: !st.freeOnly && Boolean(st.allowPaidFallback),
      freeOnly: Boolean(st.freeOnly),
      lockPreferredModel: Boolean(st.lockPreferredModel),
      allowSensitiveOnTrainingProviders: Boolean(st.allowSensitiveOnTrainingProviders),
      taskRouting: st.taskRouting || {},
      budget: st.budget || { dailyCalls: null, dailyTokens: null },
      catalogUpdateEnabled: Boolean(st.catalogUpdateEnabled),
      preferredProvider: st.preferredProvider || '',
      preferredModel: st.preferredModel || '',
      preferredModels: normalizePreferredModels(st.preferredModels || (st.preferredModel ? [st.preferredModel] : [])),
      vault: vaultInfo,
      attribution: CATALOG_ATTRIBUTION,
      catalog: PROVIDER_CATALOG.map(({ id, name, kind, pricingTier, privacyClass, avatar, verified }) => ({ id, name, kind, pricingTier, privacyClass, avatar, verified })),
      fullCatalogCount: FULL_PROVIDER_CATALOG.length,
      availableModels: buildInterleavedRankedModels(
        (st.connections || []).filter((c) => Boolean(this.key(c))),
        {
          catalogEntryFn: catalogEntry,
          isChatCapableFn: isChatCapableModelId,
          isModelUsableFn: isModelUsableNow,
          modelSupportsToolsFn: modelSupportsTools,
        },
      ),
      connections: (st.connections || []).map((c) => {
        const entry = catalogEntry(c.provider);
        const healthState = mapLegacyConnectionStatus(c);
        const models = normalizeModelsState(c.models);
        const usage = this.rateTracker.getUsageWindow(pacerKeyForConnection(c));
        return {
          id: c.id,
          provider: c.provider,
          name: c.displayName || entry?.name || c.provider,
          avatar: entry?.avatar || null,
          credentialRef: c.credentialRef,
          masked: maskKey(this.key(c)),
          keys: (c.keys || []).map((k) => ({
            ref: k.ref,
            label: k.label || 'Default',
            masked: maskKey(this.vault.get(k.ref)),
            addedAt: k.addedAt || null,
            lastVerified: k.lastVerified || null,
            expiresAt: k.expiresAt || null,
            revoked: Boolean(k.revoked),
            active: k.ref === c.credentialRef,
          })),
          status: c.status || 'UNVERIFIED',
          healthState,
          healthBadge: healthBadgeMeta(healthState),
          pricingTier: c.pricingTier || entry?.pricingTier || mapPricingTier(entry?.tier, { isLocal: c.provider === 'ollama' }),
          privacyClass: c.privacyClass || entry?.privacyClass || 'STANDARD',
          allowPrivateLan: Boolean(c.allowPrivateLan),
          isPersonalAiHub: Boolean(c.isPersonalAiHub),
          models: models.map((m) => ({
            id: m.id || m,
            displayName: m.displayName || m.id || m,
            family: m.family || inferFamily(m.id || m),
            verified: m.verified === true,
            deprecated: Boolean(m.deprecated),
            manual: Boolean(m.manual === true || m.source === 'manual'),
            capabilities: m.capabilities || {},
            contextWindow: m.contextWindow || null,
            lastVerified: m.lastVerified || null,
            source: m.source || 'discovery',
          })),
          verifiedCount: models.filter((m) => m.verified === true && !m.deprecated).length,
          deprecatedCount: models.filter((m) => m.deprecated === true).length,
          rateWindow: usage,
          circuitState: Number(c.quotaCooldownUntil || 0) > Date.now() ? 'OPEN' : (Number(c.quotaCooldownUntil || 0) > 0 ? 'HALF_OPEN' : 'CLOSED'),
          quotaCooldownUntil: Number(c.quotaCooldownUntil || 0) > Date.now() ? new Date(Number(c.quotaCooldownUntil)).toISOString() : null,
          lastError: c.lastError || null,
          lastVerified: c.lastVerified || null,
          lastDiscoveryAt: c.lastDiscoveryAt || c.cacheAt || null,
          modelSource: c.modelSource || (models.length ? 'cached' : 'none'),
          modelsStale: (() => {
            const last = Date.parse(c.lastDiscoveryAt || c.cacheAt || '') || 0;
            return !last || (Date.now() - last) >= MODEL_REFRESH_TTL_MS;
          })(),
          baseUrl: (c.provider === 'custom' || c.provider === 'ollama') ? c.baseUrl : undefined,
        };
      }),
    };
  }

  fullCatalog({ search = '', tier = '', cardFreeOnly = false, privacy = '' } = {}) {
    const q = String(search || '').trim().toLowerCase();
    const tierFilter = String(tier || '').trim().toUpperCase();
    const privFilter = String(privacy || '').trim().toUpperCase();
    const items = FULL_PROVIDER_CATALOG.filter((p) => {
      if (q && !`${p.id} ${p.name} ${p.freeOffer || ''} ${p.notes || ''}`.toLowerCase().includes(q)) return false;
      if (tierFilter && String(p.pricingTier || '').toUpperCase() !== tierFilter) return false;
      if (cardFreeOnly && p.signup?.card === true) return false;
      if (privFilter && String(p.privacyClass || '').toUpperCase() !== privFilter) return false;
      return true;
    });
    return {
      attribution: CATALOG_ATTRIBUTION,
      total: FULL_PROVIDER_CATALOG.length,
      filtered: items.length,
      providers: items,
      bestPicks: BEST_PICKS,
    };
  }

  adapter(conn) {
    const meta = catalogEntry(conn.provider) || catalogEntry('custom');
    const apiKey = this.key(conn);
    if (conn.provider === 'gemini') return new GeminiProvider({ apiKey, model: firstModel(conn), db: this.db, log: this.log });
    if (conn.provider === 'deepseek') return new DeepSeekProvider({ apiKey, model: firstModel(conn) });
    if (conn.provider === 'anthropic') return new AnthropicAdapter({ ...conn, apiKey });
    const baseUrl = normalizeBaseUrl(conn.baseUrl || meta?.baseUrl || '');
    return new OpenAICompatProvider({
      id: conn.provider,
      name: meta?.name || conn.provider,
      apiKey,
      baseUrl,
      model: firstModel(conn) || (conn.provider === 'custom' ? 'auto' : ''),
      allowPrivateLan: Boolean(conn.allowPrivateLan),
      isLocalProvider: conn.provider === 'ollama',
      isPersonalAiHub: isPersonalAiHubEndpoint(baseUrl, { isPersonalAiHub: Boolean(conn.isPersonalAiHub), provider: conn.provider }),
    });
  }

  async testConnection({ provider, apiKey, baseUrl, model, allowPrivateLan = false, isPersonalAiHub = false }) {
    const entry = catalogEntry(provider);
    const effectiveUrl = baseUrl || entry?.baseUrl || '';
    if (effectiveUrl && entry?.kind !== 'gemini' && entry?.kind !== 'anthropic' && provider !== 'deepseek') {
      const personalHub = isPersonalAiHubEndpoint(effectiveUrl, { isPersonalAiHub: Boolean(isPersonalAiHub), provider });
      const check = validateBaseUrl(effectiveUrl, { allowPrivateLan: Boolean(allowPrivateLan), isLocalProvider: provider === 'ollama' || personalHub });
      if (!check.ok) {
        throw Object.assign(new Error(check.message), {
          code: check.code,
          requiresLanConfirm: Boolean(check.requiresLanConfirm),
          classify: { code: check.code, user: check.message },
        });
      }
    }
    const id = `${provider}-probe-${Date.now().toString(36)}`;
    const ref = `${id}-credential`;
    this.vault.set(ref, apiKey);
    const fallback = (entry?.fallbackModels || []).map((mid) => ({ id: mid, displayName: mid, family: inferFamily(mid), available: true, verified: false, capabilities: normalizeCaps({}, mid, provider), source: 'documented-fallback' }));
    const conn = {
      id,
      provider,
      credentialRef: ref,
      baseUrl: effectiveUrl,
      allowPrivateLan: Boolean(allowPrivateLan),
      isPersonalAiHub: Boolean(isPersonalAiHub),
      models: model ? [{ id: model, family: inferFamily(model), verified: false }] : fallback,
    };
    try {
      let discovered = [];
      try {
        discovered = await this.discover(conn, { force: true, allowFallback: true });
      } catch (err) {
        const inferredClass = classifyProviderError(err);
        const cls = inferredClass.code === 'QUOTA_EXHAUSTED' ? inferredClass : (err.classify || inferredClass);
        if (cls.code === 'INVALID_CREDENTIAL') throw err;
      }
      if (!Array.isArray(discovered)) discovered = [];
      if (!discovered.length && model) discovered.push({ id: model, displayName: model, family: inferFamily(model), available: true, verified: false, capabilities: normalizeCaps({}, model, provider), source: 'manual' });
      if (!discovered.length) discovered = fallback;
      if (!discovered.length && (provider === 'custom' || /personal-ai|ollama|localhost|127\.0\.0\.1/i.test(String(effectiveUrl)))) {
        discovered = [{ id: 'auto', displayName: 'auto', family: 'auto', available: true, verified: false, capabilities: normalizeCaps({}, 'auto', provider), source: 'auto-default' }];
      }
      if (!discovered.length) throw Object.assign(new Error('No usable model is known for this provider. Paste the key and try again, or set Base URL for Custom.'), { code: 'MODEL_OR_ENDPOINT_UNAVAILABLE', classify: { code: 'MODEL_OR_ENDPOINT_UNAVAILABLE', user: 'No usable model is known for this provider.' } });
      // Filter out non-chat specialized models before choosing probe candidates (never drop explicit user model).
      const chatDiscovered = discovered.filter((m) => isChatCapableModelId(m?.id || m));
      const probePool = chatDiscovered.length ? chatDiscovered : discovered;
      const orderedProbes = orderProbeModels(probePool, model);
      let lastProbeErr = null;
      const verifiedSet = new Set();
      let primaryVerified = null;
      // Probe max 2 calls: strongest coding/tool model AND lightest chat model when available.
      for (const probeId of orderedProbes.slice(0, 2)) {
        const result = await this.probeModel(conn, probeId, { timeoutMs: 15000 });
        if (result.ok) {
          verifiedSet.add(probeId);
          if (!primaryVerified) primaryVerified = probeId;
          if (model && probeId === model) break;
          if (verifiedSet.size >= 2) break;
          continue;
        }
        const cls = result.error?.classify || classifyProviderError(result.error);
        if (cls.code === 'INVALID_CREDENTIAL') throw result.error;
        lastProbeErr = { error: result.error, cls, probeId };
        // On rate limit or quota across whole account, stop burning extra probes immediately.
        if (cls.code === 'RATE_LIMITED' || cls.code === 'QUOTA_EXHAUSTED') break;
      }
      if (verifiedSet.size > 0) {
        const nowIso = new Date().toISOString();
        const models = probePool.map((m) => ({
          ...m,
          verified: verifiedSet.has(m.id),
          lastVerified: verifiedSet.has(m.id) ? nowIso : (m.lastVerified || null),
        }));
        // Prefer router 'auto' on custom/Personal AI Hub, or strongest verified S/A tool-capable model.
        const bestVerified = (provider === 'custom' && verifiedSet.has('auto'))
          ? 'auto'
          : ([...verifiedSet].sort((a, b) => scoreModel({ id: b }, 'high', { requireTools: true, provider }) - scoreModel({ id: a }, 'high', { requireTools: true, provider }))[0] || primaryVerified);
        return { ok: true, models, verifiedModel: bestVerified, verifiedModels: [...verifiedSet], healthState: 'HEALTHY' };
      }
      const fallbackCls = lastProbeErr?.cls || { user: 'Connection saved, model verification pending.' };
      const models = probePool.map((m) => ({ ...m, verified: false, lastVerified: null }));
      return { ok: true, models, verifiedModel: null, warning: fallbackCls.user, healthState: 'CONNECTED' };
    } finally {
      this.vault.remove(ref);
    }
  }

  async discover(conn, { force = false, allowFallback = false } = {}) {
    const st = this.state();
    const stored = st.connections.find((c) => c.id === conn.id);
    if (!force && stored?.cacheAt && Date.now() - Date.parse(stored.cacheAt) < CACHE_MS && Array.isArray(stored.models) && stored.models.some((m) => isChatCapableModelId(m?.id || m))) {
      return stored.models;
    }
    const meta = catalogEntry(conn.provider) || {};
    const adapter = this.adapter(conn);
    let raw = [];
    try {
      if (typeof adapter.listModels === 'function' && meta.discover !== false) raw = await adapter.listModels();
      else if (conn.models?.length) raw = conn.models;
    } catch (err) {
      const cls = err.classify || classifyProviderError(err);
      if (cls.code === 'INVALID_CREDENTIAL' || cls.code === 'PERMISSION_DENIED') throw Object.assign(err, { classify: cls });
      if (!allowFallback) return [];
    }
    // Filter out non-chat models BEFORE capping, dedupe, & rank best chat models first (raise cap 48 -> 400 so full key catalogs load).
    const seenIds = new Set();
    const filtered = (raw || [])
      .map((m) => {
        if (m && typeof m === 'object' && Array.isArray(m.supportedGenerationMethods) && !m.supportedGenerationMethods.includes('generateContent')) {
          return null;
        }
        const id = String(typeof m === 'string' ? m : (m?.id || m?.name || '')).replace(/^models\//, '').trim();
        if (!id || !isChatCapableModelId(id)) return null;
        const lk = id.toLowerCase();
        if (seenIds.has(lk)) return null;
        seenIds.add(lk);
        return typeof m === 'object' ? { ...m, id, displayName: m.displayName || m.display_name || id } : { id, displayName: id };
      })
      .filter(Boolean)
      .sort((a, b) => scoreModel(b, 'medium') - scoreModel(a, 'medium'))
      .slice(0, 400);
    if (!filtered.length && allowFallback && conn.provider === 'gemini') {
      for (const id of GEMINI_MODEL_CANDIDATES) filtered.push({ id, displayName: id });
    }
    const merged = mergeModelsWithSeed(conn.provider, filtered, stored?.models || conn.models || []);
    const models = merged.models;
    if (!models.length && allowFallback && conn.models?.length) return normalizeModels(conn.models, conn.provider);
    if (stored && (merged.deprecatedIds.length || models.length)) {
      const nowIso = new Date().toISOString();
      stored.models = models;
      stored.cacheAt = nowIso;
      stored.lastDiscoveryAt = nowIso;
      stored.modelSource = filtered.length ? 'live' : 'fallback';
      this.save(st);
    }
    return models;
  }

  async refreshStaleConnections({ maxAgeMs = MODEL_REFRESH_TTL_MS, force = false } = {}) {
    const st = this.state();
    const now = Date.now();
    const eligible = (st.connections || []).filter((c) => {
      if (!c || c.status === 'INVALID' || c.healthState === 'AUTH_ERROR') return false;
      if (!this.key(c)) return false;
      if (force) return true;
      const last = Date.parse(c.lastDiscoveryAt || c.cacheAt || '') || 0;
      return !last || (now - last) >= maxAgeMs;
    });
    const results = [];
    for (const conn of eligible) {
      try {
        const models = await this.discover(conn, { force: true, allowFallback: false });
        results.push({ id: conn.id, provider: conn.provider, ok: true, count: Array.isArray(models) ? models.length : 0 });
      } catch (err) {
        results.push({ id: conn.id, provider: conn.provider, ok: false, error: String(err?.message || err).slice(0, 160) });
      }
    }
    return { checked: eligible.length, results };
  }

  startDailyRefresh({ intervalMs = MODEL_REFRESH_TTL_MS, startupDelayMs = 15_000 } = {}) {
    this.stopDailyRefresh();
    const run = () => {
      this.refreshStaleConnections({ maxAgeMs: intervalMs }).catch((err) => {
        this.log?.warn?.('[ai-hub] daily model refresh failed', { error: String(err?.message || err).slice(0, 160) });
      });
    };
    if (startupDelayMs >= 0) {
      this._startupRefreshTimer = setTimeout(run, startupDelayMs);
      this._startupRefreshTimer.unref?.();
    }
    if (intervalMs > 0) {
      this._dailyRefreshTimer = setInterval(run, intervalMs);
      this._dailyRefreshTimer.unref?.();
    }
  }

  stopDailyRefresh() {
    if (this._startupRefreshTimer) { clearTimeout(this._startupRefreshTimer); this._startupRefreshTimer = null; }
    if (this._dailyRefreshTimer) { clearInterval(this._dailyRefreshTimer); this._dailyRefreshTimer = null; }
  }

  async probeModel(conn, modelId, { timeoutMs = 15000 } = {}) {
    const adapter = this.adapter({ ...conn, models: [{ id: modelId }] });
    try {
      const result = await adapter.complete({ prompt: 'Reply with exactly: OK', system: 'Connection verification. Do not perform any other task.', json: false, model: modelId, images: [], timeoutMs });
      if (!result?.text) throw new Error('Empty model verification response.');
      return { ok: true, result };
    } catch (err) {
      const cls = err.classify || classifyProviderError(err);
      return { ok: false, error: Object.assign(new Error(cls.user || err.message), { classify: cls, cause: err }) };
    }
  }

  async probeCapabilitiesForConnection(connectionId, modelId) {
    const st = this.state();
    const conn = st.connections.find((c) => c.id === connectionId);
    if (!conn) throw new Error('Connection not found.');
    const target = modelId || firstModel(conn);
    if (!target) throw new Error('No model selected for capability probe.');
    const modelRow = normalizeModelsState(conn.models).find((m) => m.id === target);
    const adapter = this.adapter({ ...conn, models: [{ id: target }] });
    const probed = await probeModelCapabilities(adapter, target, { cached: modelRow?.probedCapabilities || null });
    conn.models = normalizeModelsState(conn.models).map((m) => {
      if (m.id !== target) return m;
      return {
        ...m,
        probedCapabilities: probed,
        verified: probed.chat === true ? true : m.verified,
        lastVerified: probed.chat === true ? probed.testedAt : m.lastVerified,
        capabilities: {
          ...(m.capabilities || {}),
          ...(typeof probed.chat === 'boolean' ? { chat: { value: probed.chat, source: 'probed', testedAt: probed.testedAt } } : {}),
          ...(typeof probed.structured_output === 'boolean' ? { structured_output: { value: probed.structured_output, source: 'probed', testedAt: probed.testedAt } } : {}),
          ...(typeof probed.tools === 'boolean' ? { tools: { value: probed.tools, source: 'probed', testedAt: probed.testedAt } } : {}),
        },
      };
    });
    if (probed.chat === true) conn.healthState = 'HEALTHY';
    this.save(st);
    return { ok: true, model: target, probed };
  }

  async runHealthCheck(connectionId = null) {
    const st = this.state();
    const targets = connectionId ? st.connections.filter((c) => c.id === connectionId) : st.connections;
    const results = [];
    for (const conn of targets) {
      if (!this.key(conn)) {
        results.push({ id: conn.id, provider: conn.provider, healthState: 'AUTH_ERROR', message: 'Missing API key.' });
        continue;
      }
      if (Number(conn.quotaCooldownUntil || 0) > Date.now()) {
        results.push({ id: conn.id, provider: conn.provider, healthState: 'QUOTA_EXCEEDED', retryAt: new Date(Number(conn.quotaCooldownUntil)).toISOString() });
        continue;
      }
      const modelId = firstModel(conn);
      if (!modelId) {
        results.push({ id: conn.id, provider: conn.provider, healthState: 'CONNECTED', message: 'No model selected yet.' });
        continue;
      }
      const probe = await this.probeModel(conn, modelId);
      if (probe.ok) {
        this.markModelVerified(conn.id, modelId, probe.result);
        results.push({ id: conn.id, provider: conn.provider, model: modelId, healthState: 'HEALTHY', durationMs: probe.result?.durationMs || null });
      } else {
        const cls = probe.error?.classify || classifyProviderError(probe.error);
        const hs = mapErrorToHealthState(cls.code);
        this.markError(conn.id, cls.user, cls.code === 'INVALID_CREDENTIAL' ? 'INVALID' : 'ERROR', cls.code);
        results.push({ id: conn.id, provider: conn.provider, model: modelId, healthState: hs, code: cls.code, message: cls.user });
      }
    }
    return results;
  }

  upsertConnection(input) {
    const st = this.state();
    const entry = catalogEntry(input.provider);
    const id = input.id || `${input.provider}-${Date.now().toString(36)}`;
    const ref = input.credentialRef || `${id}-credential`;
    const effectiveUrl = input.baseUrl || entry?.baseUrl || '';
    if (effectiveUrl && entry?.kind !== 'gemini' && entry?.kind !== 'anthropic' && input.provider !== 'deepseek') {
      const personalHub = isPersonalAiHubEndpoint(effectiveUrl, { isPersonalAiHub: Boolean(input.isPersonalAiHub), provider: input.provider });
      const check = validateBaseUrl(effectiveUrl, { allowPrivateLan: Boolean(input.allowPrivateLan), isLocalProvider: input.provider === 'ollama' || personalHub });
      if (!check.ok) {
        throw Object.assign(new Error(check.message), { code: check.code, requiresLanConfirm: Boolean(check.requiresLanConfirm) });
      }
    }
    if (input.apiKey) this.vault.set(ref, input.apiKey);
    const existingIdx = st.connections.findIndex((c) => c.id === id || (c.provider === input.provider && c.provider !== 'custom'));
    const prev = existingIdx >= 0 ? st.connections[existingIdx] : null;
    const keys = Array.isArray(input.keys)
      ? input.keys
      : (Array.isArray(prev?.keys) ? [...prev.keys] : []);
    if (input.apiKey && !keys.some((k) => k.ref === ref)) {
      keys.push({ ref, label: String(input.keyLabel || 'Default').slice(0, 48), addedAt: new Date().toISOString(), lastVerified: input.lastVerified || null, expiresAt: input.expiresAt || null, revoked: false, fail401Count: 0 });
    }
    const status = input.status || prev?.status || 'UNVERIFIED';
    const nextModels = normalizeModelsState(input.models);
    const healthState = input.healthState || mapLegacyConnectionStatus({ ...prev, status, models: nextModels, lastError: input.lastError || null });
    const next = {
      id,
      provider: input.provider,
      displayName: input.displayName || prev?.displayName || entry?.name || input.provider,
      credentialRef: ref,
      keys,
      baseUrl: effectiveUrl,
      allowPrivateLan: input.allowPrivateLan ?? prev?.allowPrivateLan ?? false,
      isPersonalAiHub: input.isPersonalAiHub ?? prev?.isPersonalAiHub ?? isPersonalAiHubEndpoint(effectiveUrl, { provider: input.provider }),
      pricingTier: input.pricingTier || prev?.pricingTier || entry?.pricingTier || mapPricingTier(entry?.tier, { isLocal: input.provider === 'ollama' }),
      privacyClass: input.privacyClass || prev?.privacyClass || entry?.privacyClass || 'STANDARD',
      status,
      healthState,
      models: nextModels,
      lastError: input.lastError ?? null,
      lastVerified: input.lastVerified ?? prev?.lastVerified ?? null,
      cacheAt: input.cacheAt || new Date().toISOString(),
    };
    if (existingIdx >= 0) st.connections[existingIdx] = { ...prev, ...next };
    else st.connections.push(next);
    this.syncLegacyKeys(st);
    return this.save(st);
  }

  addKeyToConnection(connectionId, { apiKey, label = 'Backup key', expiresAt = null, activate = false } = {}) {
    if (!apiKey) throw new Error('API key is required.');
    const st = this.state();
    const conn = st.connections.find((c) => c.id === connectionId);
    if (!conn) throw new Error('Connection not found.');
    const ref = `${conn.id}-key-${Date.now().toString(36)}`;
    this.vault.set(ref, apiKey);
    conn.keys = Array.isArray(conn.keys) ? conn.keys : [];
    conn.keys.push({ ref, label: String(label || 'Backup key').slice(0, 48), addedAt: new Date().toISOString(), lastVerified: null, expiresAt: expiresAt || null, revoked: false, fail401Count: 0 });
    if (activate) conn.credentialRef = ref;
    this.syncLegacyKeys(st);
    return this.save(st);
  }

  activateKey(connectionId, keyRef) {
    const st = this.state();
    const conn = st.connections.find((c) => c.id === connectionId);
    if (!conn) throw new Error('Connection not found.');
    const hit = (conn.keys || []).find((k) => k.ref === keyRef);
    if (!hit || !this.vault.has(keyRef)) throw new Error('Key not found.');
    conn.credentialRef = keyRef;
    conn.status = 'READY';
    conn.healthState = 'CONNECTED';
    conn.lastError = null;
    this.syncLegacyKeys(st);
    return this.save(st);
  }

  removeKey(connectionId, keyRef) {
    const st = this.state();
    const conn = st.connections.find((c) => c.id === connectionId);
    if (!conn) throw new Error('Connection not found.');
    this.vault.remove(keyRef);
    conn.keys = (conn.keys || []).filter((k) => k.ref !== keyRef);
    if (conn.credentialRef === keyRef) {
      conn.credentialRef = conn.keys[0]?.ref || '';
      if (!conn.credentialRef) {
        conn.status = 'UNVERIFIED';
        conn.healthState = 'AUTH_ERROR';
      }
    }
    this.syncLegacyKeys(st);
    return this.save(st);
  }

  removeConnection(id) {
    const st = this.state();
    const row = st.connections.find((c) => c.id === id);
    if (row) {
      if (row.credentialRef) this.vault.remove(row.credentialRef);
      for (const k of row.keys || []) {
        if (k?.ref) this.vault.remove(k.ref);
      }
      this.rateTracker.clearConnection(pacerKeyForConnection(row));
    }
    st.connections = (st.connections || []).filter((c) => c.id !== id);
    this.syncLegacyKeys(st);
    return this.save(st);
  }

  setRouting({ preferredProvider, preferredModel, preferredModels, routingMode, autoTier, allowPaidFallback, freeOnly, lockPreferredModel, allowSensitiveOnTrainingProviders, taskRouting, budget, catalogUpdateEnabled }) {
    const st = this.state();
    st.mode = 'SELECTED';
    if (preferredProvider != null) st.preferredProvider = String(preferredProvider || '');
    if (preferredModels != null || preferredModel != null) {
      const pair = normalizePreferredModels(preferredModels || (preferredModel ? [preferredModel] : []));
      st.preferredModels = pair.slice(0, 2);
      st.preferredModel = st.preferredModels[0] || '';
    }
    if (routingMode != null) {
      const rm = String(routingMode).toUpperCase();
      if (ROUTING_MODES.includes(rm)) st.routingMode = rm;
    }
    if (autoTier != null) {
      st.autoTier = normalizeAutoTier(autoTier);
    }
    if (typeof freeOnly === 'boolean') {
      st.freeOnly = freeOnly;
      st.allowPaidFallback = !freeOnly;
    }
    if (typeof allowPaidFallback === 'boolean') {
      st.allowPaidFallback = allowPaidFallback;
      if (freeOnly === undefined) st.freeOnly = !allowPaidFallback;
    }
    if (typeof lockPreferredModel === 'boolean') st.lockPreferredModel = lockPreferredModel;
    if (typeof allowSensitiveOnTrainingProviders === 'boolean') st.allowSensitiveOnTrainingProviders = allowSensitiveOnTrainingProviders;
    if (taskRouting && typeof taskRouting === 'object') st.taskRouting = { ...(st.taskRouting || {}), ...taskRouting };
    if (budget && typeof budget === 'object') st.budget = { ...(st.budget || {}), ...budget };
    if (typeof catalogUpdateEnabled === 'boolean') st.catalogUpdateEnabled = catalogUpdateEnabled;
    this.syncLegacyKeys(st);
    return this.save(st);
  }

  isRoutingLocked() {
    const st = this.state();
    return Boolean(st.preferredProvider || normalizePreferredModels(st.preferredModels).length);
  }

  upsertManualModel({ connectionId = '', provider = '', oldModelId = '', modelId = '', displayName = '', lockAfterSave = false } = {}) {
    const cleanId = String(modelId || '').replace(/^models\//, '').trim().slice(0, 140);
    if (!cleanId) throw new Error('Model ID is required.');
    const oldClean = String(oldModelId || '').replace(/^models\//, '').trim();
    const st = this.state();
    const targetConn = (st.connections || []).find((c) => (connectionId && c.id === connectionId) || (provider && (c.provider === provider || c.id === provider)))
      || (st.connections || []).find((c) => Boolean(this.key(c)));
    if (!targetConn) throw new Error('Connect an API key first before adding a model.');
    const models = normalizeModelsState(targetConn.models);
    const oldKey = oldClean.toLowerCase();
    const newKey = cleanId.toLowerCase();
    let idx = oldClean ? models.findIndex((m) => String(m.id || '').toLowerCase() === oldKey) : -1;
    if (idx < 0) idx = models.findIndex((m) => String(m.id || '').toLowerCase() === newKey);
    const existing = idx >= 0 ? models[idx] : null;
    const isRename = Boolean(oldClean && oldKey !== newKey);
    const nextEntry = {
      ...(existing || {}),
      id: cleanId,
      displayName: String(displayName || (isRename ? cleanId : existing?.displayName) || cleanId).trim().slice(0, 160),
      family: inferFamily(cleanId, existing?.family),
      available: true,
      deprecated: false,
      manual: true,
      source: 'manual',
      verified: isRename ? false : Boolean(existing?.verified),
      capabilities: existing?.capabilities && !isRename ? existing.capabilities : normalizeCaps({}, cleanId, targetConn.provider),
      updatedAt: new Date().toISOString(),
    };
    if (idx >= 0) {
      models[idx] = nextEntry;
      // Remove duplicate if renaming onto an existing id
      for (let j = models.length - 1; j >= 0; j -= 1) {
        if (j !== idx && String(models[j]?.id || '').toLowerCase() === newKey) models.splice(j, 1);
      }
    } else {
      models.unshift(nextEntry);
    }
    targetConn.models = models;
    const newRef = `${targetConn.provider}:${cleanId}`;
    const oldRef = oldClean ? `${targetConn.provider}:${oldClean}` : '';
    if (lockAfterSave || (isRename && st.preferredModel === oldRef)) {
      st.preferredProvider = targetConn.provider;
      st.preferredModel = newRef;
      st.preferredModels = [newRef];
      st.lockPreferredModel = true;
      st.routingMode = 'MANUAL';
    }
    this.syncLegacyKeys(st);
    this.save(st);
    return { ok: true, connectionId: targetConn.id, provider: targetConn.provider, model: nextEntry, ref: newRef };
  }

  deleteManualModel({ connectionId = '', provider = '', modelId = '' } = {}) {
    const cleanId = String(modelId || '').replace(/^models\//, '').trim();
    if (!cleanId) throw new Error('Model ID is required.');
    const st = this.state();
    const targetConn = (st.connections || []).find((c) => (connectionId && c.id === connectionId) || (provider && (c.provider === provider || c.id === provider)));
    if (!targetConn) throw new Error('Connection not found.');
    const lk = cleanId.toLowerCase();
    const before = normalizeModelsState(targetConn.models);
    const next = before.filter((m) => String(m.id || '').toLowerCase() !== lk);
    if (next.length === before.length) throw new Error('Model not found.');
    targetConn.models = next;
    const removedRef = `${targetConn.provider}:${cleanId}`.toLowerCase();
    if (String(st.preferredModel || '').toLowerCase() === removedRef) {
      st.preferredModel = '';
      st.preferredModels = [];
      st.lockPreferredModel = false;
      st.routingMode = 'AUTO';
    }
    this.syncLegacyKeys(st);
    this.save(st);
    return { ok: true, connectionId: targetConn.id, provider: targetConn.provider, removed: cleanId };
  }

  selectedModels() { return normalizePreferredModels(this.state().preferredModels || []); }

  syncLegacyKeys(st) {
    for (const c of st.connections || []) c.models = normalizeModelsState(c.models);
    const ds = st.connections.find((c) => c.provider === 'deepseek' && this.key(c));
    const gm = st.connections.find((c) => c.provider === 'gemini' && this.key(c));
    this.cfg.ai.deepseekKey = ds ? this.key(ds) : '';
    this.cfg.ai.geminiKey = gm ? this.key(gm) : '';
    const dsModels = normalizeModelsState(ds?.models);
    const gmModels = normalizeModelsState(gm?.models);
    if (dsModels.find((m) => m.verified)?.id) this.cfg.ai.deepseekModel = dsModels.find((m) => m.verified).id;
    if (gmModels.find((m) => m.verified)?.id) this.cfg.ai.geminiModel = gmModels.find((m) => m.verified).id;
    const preferred = st.preferredProvider || '';
    this.cfg.ai.provider = preferred || gm?.provider || ds?.provider || st.connections?.[0]?.provider || 'gemini';
  }

  candidates(task, modelRef = '', {
    explicitModel = false,
    cooldownProviders = [],
    preferredTier = 'auto',
    preferStrongModel = false,
    allowModelEscalation = true,
    lockModel: callerLockModel = null,
    includeFallbacks = false,
    estimatedTokens = 0,
    sensitiveData = false,
    allowPaidFallback = null,
    requireVision = false,
    requireTools = false,
    avoidModels = [],
  } = {}) {
    const effectivePreferredTier = (preferredTier && preferredTier !== 'auto') ? preferredTier : (preferStrongModel ? 'strong' : 'auto');
    const st = this.state();
    const level = taskComplexity(task);
    const agentStrength = isAgentStrengthTask(task);
    const freeOnly = Boolean(st.freeOnly);
    // Rule (b): User-entered paid keys are usable by default unless freeOnly toggle is enabled
    // (or caller explicitly passed allowPaidFallback: false).
    const allowPaid = freeOnly
      ? false
      : (allowPaidFallback != null ? Boolean(allowPaidFallback) : Boolean(st.allowPaidFallback !== false));
    const skipped = new Set((Array.isArray(cooldownProviders) ? cooldownProviders : []).map((v) => String(v).toLowerCase()));
    const now = Date.now();
    let list = (st.connections || []).filter((c) => {
      if (!this.key(c)) return false;
      if (c.status === 'INVALID' || c.healthState === 'AUTH_ERROR') return false;
      if (skipped.has(String(c.provider || '').toLowerCase()) || skipped.has(String(c.id || '').toLowerCase())) return false;
      if (Number(c.quotaCooldownUntil || 0) > now) return false;
      const entry = catalogEntry(c.provider);
      const priv = c.privacyClass || entry?.privacyClass || 'STANDARD';
      if (!isPrivacyAllowed(priv, { sensitiveData, allowSensitiveOnTrainingProviders: Boolean(st.allowSensitiveOnTrainingProviders) })) return false;
      return true;
    });

    // Respect soft rate-limit tracking only when another connection can take the call.
    if (includeFallbacks && !explicitModel && list.length > 1) {
      const fitting = list.filter((c) => this.rateTracker.canFit(pacerKeyForConnection(c), estimatedTokens, now).ok);
      if (fitting.length) list = fitting;
    }

    const selected = normalizePreferredModels(st.preferredModels || []);
    const prefProv = String(st.preferredProvider || '').toLowerCase();
    const taskOverride = st.taskRouting?.[String(task || '').toUpperCase()] || '';
    const effectiveModelRef = modelRef || (!explicitModel && st.routingMode === 'TASK' && taskOverride ? taskOverride : '');

    if (!includeFallbacks && !explicitModel && !effectiveModelRef && !selected.length && prefProv) {
      list = list.filter((c) => String(c.provider || '').toLowerCase() === prefProv || String(c.id || '').toLowerCase() === prefProv);
    }

    const hasNonPaidConn = list.some((c) => {
      const entry = catalogEntry(c.provider);
      const tl = c.pricingTier || entry?.pricingTier || mapPricingTier(entry?.tier, { isLocal: c.provider === 'ollama' });
      return !isPaidTier(tl);
    });

    const lockModel = callerLockModel === false
      ? Boolean(st.lockPreferredModel)
      : (callerLockModel === true || Boolean(st.lockPreferredModel));
    const autoTier = normalizeAutoTier(st.autoTier);
    const wantsStrongPlanning = effectivePreferredTier === 'strong' || preferStrongModel === true || isPlanningTask(task);
    const canEscalate = allowModelEscalation !== false;
    const enforceStrongModel = ((agentStrength || requireTools) && autoTier === 'max' && canEscalate || wantsStrongPlanning) && !explicitModel && !lockModel;

    const out = [];
    for (const conn of list) {
      const entry = catalogEntry(conn.provider);
      const tierLabel = conn.pricingTier || entry?.pricingTier || mapPricingTier(entry?.tier, { isLocal: conn.provider === 'ollama' });
      const connIsPaid = isPaidTier(tierLabel);
      const isExplicitlyPreferred = selected.some((s) => s.startsWith(`${conn.provider}:`) || s.startsWith(`${conn.id}:`))
        || prefProv === String(conn.provider || '').toLowerCase()
        || prefProv === String(conn.id || '').toLowerCase()
        || (effectiveModelRef && (effectiveModelRef.startsWith(`${conn.provider}:`) || effectiveModelRef.startsWith(`${conn.id}:`)));
      // Block paid connections when freeOnly is strictly active, or silent fallback to paid while free exists.
      if (connIsPaid && freeOnly && !explicitModel) continue;
      if (includeFallbacks && connIsPaid && !allowPaid && !explicitModel && !isExplicitlyPreferred && hasNonPaidConn) continue;

      let models = normalizeModelsState(conn.models);
      if (!models.length) {
        const fb = conn.provider === 'gemini' && !(entry?.fallbackModels || []).length
          ? GEMINI_MODEL_CANDIDATES
          : (entry?.fallbackModels || []);
        models = fb.map((id) => ({ id, family: inferFamily(id), verified: false }));
      }
      // Method C — strong tasks: if the connection only lists Tier-C models (e.g. gemini-*-flash-lite),
      // expand with provider fallback candidates (Flash/Pro) so planning/create can use a stronger model
      // on the same API key instead of silently running flash-lite.
      if (enforceStrongModel && models.length && models.every((m) => isWeakCodingModel(m.id))) {
        const fb = conn.provider === 'gemini' && !(entry?.fallbackModels || []).length
          ? GEMINI_MODEL_CANDIDATES
          : (entry?.fallbackModels || []);
        for (const id of fb) {
          if (!id || isWeakCodingModel(id)) continue;
          if (!models.some((m) => String(m.id).toLowerCase() === String(id).toLowerCase())) {
            models.push({ id, family: inferFamily(id), verified: false, _promotedFromWeakOnly: true });
          }
        }
      }
      const chatModels = models.filter((m) => isChatCapableModelId(m.id));
      const basePool = (requireTools || enforceStrongModel) ? chatModels : (chatModels.length ? chatModels : models);
      if (!basePool.length) continue;
      // Filter out per-model cooldowns (OPEN); models whose 10m/15m cooldown expired re-enter as HALF_OPEN probes.
      const notCooling = basePool.filter((m) => isModelUsableNow(m) && !m.deprecated && !(Number(m.quotaCooldownUntil || 0) > now));
      const pool = notCooling.length ? notCooling : [];
      if (!pool.length) continue;
      // Hard-block weak models (flash-lite, nano, mini, 3B-14B, koboldcpp, command-a-reasoning) for coding/tool tasks.
      const strengthFiltered = enforceStrongModel ? pool.filter((m) => !isWeakCodingModel(m.id)) : pool;
      if (enforceStrongModel && !strengthFiltered.length) continue;
      const toolFiltered = requireTools ? strengthFiltered.filter((m) => modelSupportsTools(m, { provider: conn.provider })) : strengthFiltered;
      if (requireTools && !toolFiltered.length) continue;
      const verified = toolFiltered.filter((m) => m.verified === true);
      // Never allow verified:true on weaker models to trap routing away from S/A models.
      const usable = agentStrength
        ? toolFiltered
        : (verified.length ? verified : toolFiltered);
      for (const model of usable) {
        if (!model?.id) continue;
        if (estimatedTokens > 0 && model.contextWindow && estimatedTokens > Number(model.contextWindow) * 0.95) continue;
        if (requireVision && model.capabilities?.vision?.value === false) continue;
        if (requireTools && !modelSupportsTools(model, { provider: conn.provider })) continue;
        const ref = `${conn.provider}:${model.id}`;
        const legacyRef = `${conn.id}:${model.id}`;
        if (effectiveModelRef && effectiveModelRef !== ref && effectiveModelRef !== legacyRef) continue;
        const allowPromoted = enforceStrongModel && Boolean(model._promotedFromWeakOnly) && !explicitModel && !lockModel;
        if (!includeFallbacks && !explicitModel && !effectiveModelRef && selected.length && !allowPromoted && !selected.includes(ref) && !selected.includes(legacyRef)) continue;
        const ewma = this.rateTracker.ewmaFor(`${pacerKeyForConnection(conn)}:${model.id}`);
        const baseScore = scoreModel(model, effectivePreferredTier === 'strong' ? 'high' : effectivePreferredTier === 'fast' ? 'low' : level, {
          routingMode: st.routingMode || 'AUTO',
          pricingTier: tierLabel,
          ewma,
          requireTools,
          provider: conn.provider,
        });
        const tierCode = modelTier(model.id);
        const tierRank = modelTierRank(model.id);
        const budgetNotice = agentStrength ? budgetNoticeForModel(model.id) : null;
        const connHalfOpen = Number(conn.quotaCooldownUntil || 0) > 0 && Number(conn.quotaCooldownUntil || 0) <= now;
        const modelHalfOpen = (Number(model.quotaCooldownUntil || 0) > 0 && Number(model.quotaCooldownUntil || 0) <= now)
          || (Number(model.unavailableUntil || 0) > 0 && Number(model.unavailableUntil || 0) <= now);
        out.push({
          conn,
          model: model.id,
          family: model.family || inferFamily(model.id),
          tier: tierCode,
          tierRank,
          pricingTier: tierLabel,
          isPaid: connIsPaid,
          verified: model.verified === true,
          tools: modelSupportsTools(model, { provider: conn.provider }),
          circuitState: (connHalfOpen || modelHalfOpen) ? 'HALF_OPEN' : 'CLOSED',
          ref,
          ewma,
          budgetNotice,
          score: baseScore,
        });
      }
    }

    if (!out.length && !explicitModel && (includeFallbacks || (!selected.length && !prefProv))) {
      for (const conn of list) {
        const entry = catalogEntry(conn.provider);
        const tierLabel = conn.pricingTier || entry?.pricingTier || mapPricingTier(entry?.tier, { isLocal: conn.provider === 'ollama' });
        if (isPaidTier(tierLabel) && (freeOnly || (!allowPaid && hasNonPaidConn))) continue;
        const models = normalizeModelsState(conn.models).filter((m) => (
          isChatCapableModelId(m.id)
          && !m.deprecated
          && !(Number(m.quotaCooldownUntil || 0) > now)
          && isModelUsableNow(m)
          && (!enforceStrongModel || !isWeakCodingModel(m.id))
          && (!requireTools || modelSupportsTools(m, { provider: conn.provider }))
        ));
        const fb = conn.provider === 'gemini' && !(entry?.fallbackModels || []).length
          ? GEMINI_MODEL_CANDIDATES
          : (entry?.fallbackModels || []);
        const rawModels = normalizeModelsState(conn.models);
        const onlyWeakConfigured = enforceStrongModel && rawModels.length > 0 && rawModels.every((m) => isWeakCodingModel(m.id));
        // Method C: if user only saved flash-lite/nano, still try stronger models on the same
        // provider key (Gemini Pro/Flash, etc.) so PANEL_PLANNING / AGENT_CREATE are not trapped on Tier C.
        const fbValid = fb
          .filter((id) => {
            if (onlyWeakConfigured && String(id || '').toLowerCase() === 'auto') return false;
            return (!enforceStrongModel || !isWeakCodingModel(id)) && (!requireTools || isToolCallingModelId(id, { provider: conn.provider }));
          })
          .map((id) => ({ id }));
        if (onlyWeakConfigured && fbValid.length && enforceStrongModel) {
          for (const m of fbValid) {
            if (!models.some((x) => String(x.id).toLowerCase() === String(m.id).toLowerCase())) {
              models.push({ id: m.id, family: inferFamily(m.id), verified: false, _promotedFromWeakOnly: true });
            }
          }
        }
        const first = models[0] || fbValid[0];
        if (first?.id) out.push({ conn, model: first.id, family: inferFamily(first.id), tier: modelTier(first.id), tierRank: modelTierRank(first.id), pricingTier: tierLabel, isPaid: isPaidTier(tierLabel), tools: modelSupportsTools(first, { provider: conn.provider }), circuitState: 'CLOSED', ref: `${conn.provider}:${first.id}`, ewma: null, budgetNotice: agentStrength ? budgetNoticeForModel(first.id) : null, score: 1 });
      }
    }

    const avoidSet = new Set((Array.isArray(avoidModels) ? avoidModels : []).map((v) => String(v || '').trim().toLowerCase()).filter(Boolean));
    const isAvoided = (p) => {
      if (!avoidSet.size) return false;
      const modelId = String(p.model || '').toLowerCase();
      const provId = String(p.conn?.provider || '').toLowerCase();
      const connId = String(p.conn?.id || '').toLowerCase();
      return avoidSet.has(modelId) || avoidSet.has(`${provId}:${modelId}`) || avoidSet.has(`${connId}:${modelId}`);
    };
    const filteredOut = avoidSet.size ? out.filter((p) => !isAvoided(p)) : out;
    const finalOut = filteredOut.length ? filteredOut : out;

    const added = new Map((st.connections || []).map((c, i) => [c.id, st.connections.length - i]));
    const rank = new Map(selected.map((ref, i) => [ref, selected.length - i]));
    const rankOf = (p) => rank.get(p.ref) || rank.get(`${p.conn.id}:${p.model}`) || 0;
    const provBoost = (p) => (prefProv && (String(p.conn.provider || '').toLowerCase() === prefProv || String(p.conn.id || '').toLowerCase() === prefProv) ? 1 : 0);
    const tier = String(effectivePreferredTier || 'auto').toLowerCase();
    const hasAnyEwma = finalOut.some((p) => p.ewma && p.ewma.calls > 0);

    // Rule (d): If user picked a model >= 2 tiers weaker than strongest available for an Agent task
    // and lockPreferredModel is off, automatically promote stronger models ahead of it (and tag advice).
    const strongestCand = [...finalOut].sort((a, b) => compareModelsForTask(a, b, { task: 'AGENT_CREATE', autoTier: 'max' }))[0] || null;
    const shouldOverrideWeakSelection = agentStrength && autoTier === 'max' && !explicitModel && !lockModel && selected.length > 0 && strongestCand;

    return finalOut.sort((a, b) => {
      if (shouldOverrideWeakSelection) {
        const aRank = rankOf(a);
        const bRank = rankOf(b);
        const aWeakOverride = aRank > 0 && isTierGapTooLarge(a.model, strongestCand.model, 2);
        const bWeakOverride = bRank > 0 && isTierGapTooLarge(b.model, strongestCand.model, 2);
        if (aWeakOverride || bWeakOverride) {
          const cmp = compareModelsForTask(a, b, { task, hasEwma: hasAnyEwma, preferFast: tier === 'fast', autoTier });
          if (cmp !== 0) return cmp;
        }
      }
      if (!agentStrength || lockModel || (selected.length && !shouldOverrideWeakSelection)) {
        const rDiff = rankOf(b) - rankOf(a);
        if (rDiff) return rDiff;
      }
      // Rule (a): For Agent/Planning/Coding tasks (or non-max autoTier profiles), sort by autoTier profile priority.
      if ((wantsStrongPlanning || agentStrength || autoTier !== 'max') && st.routingMode !== 'MANUAL') {
        const cmp = compareModelsForTask(a, b, { task, hasEwma: hasAnyEwma, preferFast: tier === 'fast', autoTier: wantsStrongPlanning ? 'max' : autoTier });
        if (cmp !== 0) return cmp;
      }
      const pDiff = provBoost(b) - provBoost(a);
      if (pDiff) return pDiff;
      if ((hasAnyEwma || !selected.length) && st.routingMode !== 'MANUAL') {
        const sDiff = tier === 'fast' && hasAnyEwma && a.ewma?.latencyMs && b.ewma?.latencyMs
          ? (a.ewma.latencyMs - b.ewma.latencyMs)
          : (b.score - a.score);
        if (Math.abs(sDiff) >= 0.5) return sDiff;
      }
      return (added.get(b.conn.id) || 0) - (added.get(a.conn.id) || 0) || (b.score - a.score);
    });
  }

  async execute({
    task,
    prompt,
    system,
    json = false,
    images = [],
    tools = null,
    toolChoice = null,
    requireTools: forceRequireTools = false,
    modelRef = '',
    explicitModel = false,
    signal = null,
    timeoutMs = 0,
    cancelSignal = null,
    preferredTier = 'auto',
    preferStrongModel = false,
    allowModelEscalation = true,
    lockModel: callerLockModel = null,
    cooldownProviders = [],
    avoidModels = [],
    sensitiveData = false,
    allowPaidFallback = null,
    allowWeakModel = false,
  }) {
    const effectivePreferredTier = (preferredTier && preferredTier !== 'auto') ? preferredTier : (preferStrongModel ? 'strong' : 'auto');
    const st = this.state();
    const level = taskComplexity(task);
    const estimatedTokens = estimateTokensFromText(`${system || ''}\n${prompt || ''}`);
    const allowPaid = allowPaidFallback != null ? Boolean(allowPaidFallback) : Boolean(st.allowPaidFallback);
    const preferred = normalizePreferredModels(st.preferredModels || (st.preferredModel ? [st.preferredModel] : []));
    const explicitRef = String(modelRef || '').trim();
    const stateLockedRef = (st.lockPreferredModel && st.preferredModel) ? String(st.preferredModel).trim() : '';
    const isLockedSelection = Boolean((explicitModel && explicitRef) || stateLockedRef);
    const effectiveLockedRef = (explicitModel && explicitRef) ? explicitRef : stateLockedRef;
    const requireVision = Array.isArray(images) && images.length > 0;
    const explicitNoTools = forceRequireTools === false && (!Array.isArray(tools) || tools.length === 0);
    const requireTools = explicitNoTools
      ? false
      : (Boolean(forceRequireTools) || (Array.isArray(tools) && tools.length > 0) || TOOL_CALLING_TASKS.has(String(task || '').toUpperCase()));

    const makeLockedError = ({ ref, model, provider, providerName, reasonCode, detail = '', retryAfterMs = 0, exhausted = false, providerFailures = [] }) => {
      const code = exhausted ? 'AI_LOCKED_MODEL_EXHAUSTED' : 'AI_LOCKED_MODEL_FAILED';
      const label = ref || `${provider || 'ai'}:${model || 'model'}`;
      const suffix = detail ? ` ${detail}` : '';
      const msg = exhausted
        ? `Locked model ${label} stopped (${reasonCode}): quota or rate limit reached.${suffix} No fallback model was used.`
        : `Locked model ${label} stopped (${reasonCode}).${suffix} No fallback model was used.`;
      return Object.assign(new Error(msg), {
        code,
        reasonCode,
        lockedModel: label,
        lockedModelName: model || label,
        provider: provider || null,
        providerName: providerName || provider || '',
        noFallback: true,
        ...(retryAfterMs > 0 ? { retryAfterMs } : {}),
        providerErrors: [msg],
        providerFailures: providerFailures.length ? providerFailures : [{
          provider: provider || null,
          model: model || null,
          code: reasonCode,
          ...(retryAfterMs > 0 ? { retryAfterMs } : {}),
          message: msg.slice(0, 240),
        }],
      });
    };

    let picks = isLockedSelection
      ? []
      : this.candidates(task, '', {
        explicitModel: false,
        preferredTier: effectivePreferredTier,
        preferStrongModel: Boolean(preferStrongModel),
        allowModelEscalation: allowModelEscalation !== false,
        lockModel: callerLockModel,
        cooldownProviders,
        avoidModels,
        includeFallbacks: true,
        estimatedTokens,
        sensitiveData,
        allowPaidFallback: allowPaid,
        requireVision,
        requireTools,
      });

    if (isLockedSelection) {
      const want = effectiveLockedRef;
      const parts = want.split(':');
      const prov = parts.length > 1 ? parts[0] : (st.preferredProvider || '');
      const mid = parts.length > 1 ? parts.slice(1).join(':') : want;
      const nowMs = Date.now();
      let conn = null;
      if (prov) {
        conn = (st.connections || []).find((c) => (c.provider === prov || c.id === prov) && this.key(c) && c.status !== 'INVALID')
          || (st.connections || []).find((c) => c.provider === prov || c.id === prov)
          || null;
      } else {
        conn = (st.connections || []).find((c) => this.key(c) && c.status !== 'INVALID' && normalizeModelsState(c.models).some((m) => m.id === mid))
          || null;
      }
      const resolvedProvider = conn?.provider || prov || '';
      const resolvedProviderName = conn?.displayName || catalogEntry(resolvedProvider)?.name || resolvedProvider;
      const resolvedRef = resolvedProvider ? `${resolvedProvider}:${mid}` : want;
      if (!conn || !this.key(conn)) {
        throw makeLockedError({
          ref: resolvedRef,
          model: mid,
          provider: resolvedProvider,
          providerName: resolvedProviderName,
          reasonCode: 'NO_KEY',
          detail: 'No active API key is connected for this model.',
          exhausted: false,
        });
      }
      if (conn.status === 'INVALID' || conn.healthState === 'AUTH_ERROR') {
        throw makeLockedError({
          ref: resolvedRef,
          model: mid,
          provider: resolvedProvider,
          providerName: resolvedProviderName,
          reasonCode: 'INVALID_CREDENTIAL',
          detail: 'The API key for this model is invalid or unauthorized.',
          exhausted: false,
        });
      }
      const existingModel = normalizeModelsState(conn.models).find((m) => m.id === mid);
      const connCoolingUntil = Number(conn.quotaCooldownUntil || 0);
      const modelCoolingUntil = Number(existingModel?.quotaCooldownUntil || 0);
      const coolingUntil = Math.max(connCoolingUntil > nowMs ? connCoolingUntil : 0, modelCoolingUntil > nowMs ? modelCoolingUntil : 0);
      if (coolingUntil > nowMs) {
        const retryAfterMs = coolingUntil - nowMs;
        const isRateLimit = String(existingModel?.quotaCooldownReason || '').toLowerCase() === 'rate_limit';
        throw makeLockedError({
          ref: resolvedRef,
          model: mid,
          provider: resolvedProvider,
          providerName: resolvedProviderName,
          reasonCode: isRateLimit ? 'RATE_LIMITED' : 'QUOTA_EXHAUSTED',
          detail: 'This model is paused due to quota or rate limit cooldown.',
          retryAfterMs,
          exhausted: true,
        });
      }
      if (existingModel && !isModelUsableNow(existingModel)) {
        throw makeLockedError({
          ref: resolvedRef,
          model: mid,
          provider: resolvedProvider,
          providerName: resolvedProviderName,
          reasonCode: 'MODEL_OR_ENDPOINT_UNAVAILABLE',
          detail: 'This model is currently unavailable for your key.',
          exhausted: false,
        });
      }
      // Strict single-model lock: NEVER append sameConnectionBackups or ladder fallbacks.
      picks = [{
        conn,
        model: mid,
        family: inferFamily(mid),
        tier: modelTier(mid),
        tierRank: modelTierRank(mid),
        ref: resolvedRef,
        budgetNotice: null,
        score: 100,
      }];
    } else {
      const ladderMax = Number(process.env.AI_LADDER_MAX || 4);
      const agentStrength = isAgentStrengthTask(task);
      const ladder = picks.length > 1
        ? (agentStrength ? picks.slice(0, Math.max(1, ladderMax)) : sameFamilyFirstLadder(picks, ladderMax))
        : picks;
      const strongestRef = ladder[0]?.model || picks[0]?.model || '';
      const lockModel = Boolean(st.lockPreferredModel);
      const enforceStrongPref = (agentStrength || requireTools) && !lockModel;
      const avoidSet = new Set((Array.isArray(avoidModels) ? avoidModels : []).map((v) => String(v || '').trim().toLowerCase()).filter(Boolean));
      const isAvoidedRef = (provId, connId, mid) => {
        if (!avoidSet.size) return false;
        const lm = String(mid || '').toLowerCase();
        const lp = String(provId || '').toLowerCase();
        const lc = String(connId || '').toLowerCase();
        return avoidSet.has(lm) || avoidSet.has(`${lp}:${lm}`) || avoidSet.has(`${lc}:${lm}`);
      };
      if (preferred.length && (!agentStrength || lockModel || !isTierGapTooLarge(preferred[0].split(':').slice(1).join(':'), strongestRef, 2))) {
        const skipped = new Set((Array.isArray(cooldownProviders) ? cooldownProviders : []).map((v) => String(v).toLowerCase()));
        const primaryList = [];
        const seenPrimary = new Set();
        for (const pref of preferred) {
          const [prov, ...rest] = String(pref || '').split(':');
          const mid = rest.join(':');
          if (enforceStrongPref && mid && isWeakCodingModel(mid)) continue;
          let found = picks.find((p) => p.ref === pref || `${p.conn.id}:${p.model}` === pref);
          if (!found && mid && !isAvoidedRef(prov, prov, mid)) {
            const conn = (st.connections || []).find((c) => (c.provider === prov || c.id === prov) && this.key(c) && c.status !== 'INVALID' && !skipped.has(String(c.provider || '').toLowerCase()) && !skipped.has(String(c.id || '').toLowerCase()) && !(Number(c.quotaCooldownUntil || 0) > Date.now()));
            if (conn && !isAvoidedRef(conn.provider, conn.id, mid)) {
              const existing = normalizeModelsState(conn.models).find((m) => m.id === mid);
              const toolOk = !requireTools || (existing ? modelSupportsTools(existing, { provider: conn.provider }) : isToolCallingModelId(mid, { provider: conn.provider }));
              if (toolOk && (!existing || (isModelUsableNow(existing) && !(Number(existing.quotaCooldownUntil || 0) > Date.now())))) {
                found = { conn, model: mid, family: inferFamily(mid), tier: modelTier(mid), tierRank: modelTierRank(mid), ref: `${conn.provider}:${mid}`, budgetNotice: agentStrength ? budgetNoticeForModel(mid) : null, score: 200 };
              }
            }
          }
          if (found) {
            const k = `${found.conn.id}:${found.model}`;
            if (!seenPrimary.has(k)) { seenPrimary.add(k); primaryList.push(found); }
          }
        }
        if (primaryList.length) {
          const first = primaryList[0];
          const verifiedIds = new Set(normalizeModelsState(first.conn.models).filter((m) => m.verified === true).map((m) => m.id));
          const verifiedBackups = sameConnectionBackups(first, preferred, level)
            .filter((b) => verifiedIds.has(b.model)
              && (!enforceStrongPref || !isWeakCodingModel(b.model))
              && (!requireTools || isToolCallingModelId(b.model, { provider: first.conn.provider }))
              && !isAvoidedRef(first.conn.provider, first.conn.id, b.model));
          const merged = [];
          const seen = new Set();
          for (const item of [...primaryList, ...verifiedBackups, ...ladder]) {
            const k = `${item.conn.id}:${item.model}`;
            if (!seen.has(k)) { seen.add(k); merged.push(item); }
          }
          picks = merged;
        } else {
          picks = ladder;
        }
      } else {
        picks = ladder;
      }
    }

    if (!picks.length && !isLockedSelection) {
      // Auto-discover once on demand for any configured connection missing usable chat models (with cooldown).
      const nowMs = Date.now();
      const discoverable = (st.connections || []).filter((c) => {
        if (!this.key(c) || c.status === 'INVALID' || c.healthState === 'AUTH_ERROR') return false;
        if (Number(c.quotaCooldownUntil || 0) > nowMs) return false;
        const lastTry = Number(this._autoDiscoverAttemptedAt.get(c.id) || 0);
        if (nowMs - lastTry < AUTO_DISCOVER_COOLDOWN_MS) return false;
        return !normalizeModelsState(c.models).some((m) => isChatCapableModelId(m.id) && isModelUsableNow(m) && !m.deprecated);
      }).slice(0, 2);
      for (const conn of discoverable) {
        this._autoDiscoverAttemptedAt.set(conn.id, nowMs);
        try {
          await this.discover(conn, { force: true, allowFallback: true });
        } catch { /* keep going */ }
      }
      if (discoverable.length) {
        picks = this.candidates(task, '', {
          explicitModel: false,
          preferredTier: effectivePreferredTier,
          preferStrongModel: Boolean(preferStrongModel),
          allowModelEscalation: allowModelEscalation !== false,
          lockModel: callerLockModel,
          cooldownProviders,
          avoidModels,
          includeFallbacks: true,
          estimatedTokens,
          sensitiveData,
          allowPaidFallback: allowPaid,
          requireVision,
          requireTools,
        });
      }
    }

    if (!picks.length) {
      const nowMs = Date.now();
      const configured = (st.connections || []).filter((c) => this.key(c) && c.status !== 'INVALID');
      const quotaCooling = configured.filter((c) => Number(c.quotaCooldownUntil || 0) > nowMs);
      const agentStrengthTask = isAgentStrengthTask(task);
      const enforceStrongHere = (agentStrengthTask || requireTools) && !isLockedSelection && !st.lockPreferredModel;
      const nonCoolingWithEligible = configured.filter((c) => {
        if (Number(c.quotaCooldownUntil || 0) > nowMs) return false;
        const models = normalizeModelsState(c.models);
        return models.some((m) => (
          isChatCapableModelId(m.id)
          && !m.deprecated
          && isModelUsableNow(m)
          && !(Number(m.quotaCooldownUntil || 0) > nowMs)
          && (!requireTools || modelSupportsTools(m, { provider: c.provider }))
          && (!enforceStrongHere || !isWeakCodingModel(m.id))
        ));
      });
      if (configured.length && quotaCooling.length > 0 && (quotaCooling.length === configured.length || nonCoolingWithEligible.length === 0)) {
        const providerFailures = quotaCooling.map((c) => ({ provider: c.provider, connectionId: c.id, model: null, code: 'QUOTA_COOLDOWN', retryAt: new Date(Number(c.quotaCooldownUntil)).toISOString(), message: 'Provider quota cooldown is still active.' }));
        throw Object.assign(new Error('All configured AI providers are paused because their quota or balance is exhausted. Add credits or wait for quota recovery, then resume the task.'), { code: 'AI_QUOTA', providerFailures, providerErrors: providerFailures.map((x) => `${x.provider}: quota cooldown`) });
      }
      if (sensitiveData && configured.length) {
        throw Object.assign(new Error('No eligible privacy-safe AI provider is available for sensitive data. Connect a local or standard-privacy provider, or confirm override in Settings.'), { code: 'AI_PRIVACY_BLOCKED' });
      }
      // A6: soft handling — allow opt-in (allowWeakModel) to build a simple app instead of permanent block
      if ((agentStrengthTask || requireTools) && configured.length) {
        const weakEntries = configured.flatMap((c) => (
          normalizeModelsState(c.models)
            .filter((m) => isChatCapableModelId(m.id) && !m.deprecated && isModelUsableNow(m) && isWeakCodingModel(m.id) && (!requireTools || modelSupportsTools(m, { provider: c.provider })))
            .map((m) => ({ conn: c, model: m.id, family: inferFamily(m.id), tier: modelTier(m.id), tierRank: modelTierRank(m.id), ref: `${c.provider}:${m.id}`, budgetNotice: 'Using lightweight model (simple app mode).', score: 40 }))
        ));
        const explicitStrongRequest = effectivePreferredTier === 'strong' || preferStrongModel === true || isPlanningTask(task);
        const allowWeakHere = explicitStrongRequest ? Boolean(allowWeakModel) : (Boolean(allowWeakModel) || Boolean(st?.allowWeakModel) || process.env.AI_ALLOW_WEAK_MODEL === '1');
        if (weakEntries.length > 0 && allowWeakHere) {
          picks = weakEntries.slice(0, 3);
        } else if (weakEntries.length > 0) {
          throw Object.assign(
            new Error('Only lightweight models are currently available on your connected keys. A stronger model is recommended. You can still build a simple app with the available model.'),
            {
              code: 'AI_WEAK_MODEL_BLOCKED',
              needsWeakModelChoice: true,
              weakModels: weakEntries.map((x) => x.ref).slice(0, 6),
              choices: ['add_stronger_model', 'build_simple_app'],
              soft: true,
            },
          );
        }
      }
      if (requireTools && configured.length) {
        throw Object.assign(new Error('No configured AI provider has a tool-calling capable model available. Add an API key for a provider that supports tool calling (e.g., Gemini, OpenAI, Anthropic, DeepSeek, OpenRouter, Groq, Mistral) in Settings.'), { code: 'AI_TOOL_CALLING_UNAVAILABLE' });
      }
      throw Object.assign(new Error('No eligible verified AI model is available for this task. Check provider settings, API key, and cooldown status.'), { code: 'AI_UNAVAILABLE' });
    }

    // Shadow-mode recommendation logging (metadata only, zero prompts or keys).
    if (picks.length > 1) {
      const bestEwma = [...picks].sort((a, b) => (b.score || 0) - (a.score || 0))[0];
      if (bestEwma && bestEwma.ref !== picks[0].ref) {
        this.rateTracker.recordShadowDecision({ task, selectedRef: picks[0].ref, recommendedRef: bestEwma.ref, mode: st.routingMode || 'AUTO', reason: 'higher_score' });
      }
    }

    const errors = [];
    const seenClasses = new Set();
    const providerErrors = [];
    let tries = 0;
    const startedAt = Date.now();
    const taskUpper = String(task || '').toUpperCase();
    const isInteractive = INTERACTIVE_TASKS.has(taskUpper);
    const isPlanningFast = PLANNING_FAST_TASKS.has(taskUpper);
    const isCodeOrAgent = !isPlanningFast && (isAgentStrengthTask(taskUpper) || (Array.isArray(tools) && tools.length > 0));
    const defaultMaxTokens = isPlanningFast ? 12288 : (isCodeOrAgent ? 8192 : 0);
    const perAttemptCap = isInteractive
      ? (timeoutMs > 0 ? Math.min(timeoutMs, 35_000) : 30_000)
      : isPlanningFast
        ? (timeoutMs > 0 ? Math.min(timeoutMs, 90_000) : 90_000)
        : isCodeOrAgent
          ? (timeoutMs > 0 ? Math.min(timeoutMs, 150_000) : (isLockedSelection ? 120_000 : 90_000))
          : (timeoutMs > 0 ? Math.min(timeoutMs, 90_000) : 60_000);
    const totalBudget = isInteractive
      ? 60_000
      : isPlanningFast
        ? 90_000
        : isCodeOrAgent
          ? (timeoutMs > 0 ? Math.max(perAttemptCap, Math.round(timeoutMs * 1.5)) : 240_000)
          : (timeoutMs > 0 ? Math.round(timeoutMs * 1.5) : 140_000);
    const badConnections = new Set();
    const queuedKeys = new Set(picks.map((p) => `${p.conn.id}:${p.model}`));
    const attemptedLowerTierByConn = new Map(); // connId -> Set<modelId> tried via quota lower-tier fallback
    const quotaFallbackQueuedByConn = new Map(); // connId -> count of random lower-tier probes already scheduled

    for (let idx = 0; idx < picks.length; idx += 1) {
      const pick = picks[idx];
      if (cancelSignal?.aborted) break;
      if (badConnections.has(pick.conn.id)) continue;
      let attemptSignal = signal;
      let attemptTimeoutMs = perAttemptCap || timeoutMs;
      if (perAttemptCap > 0) {
        const remaining = totalBudget > 0 ? totalBudget - (Date.now() - startedAt) : perAttemptCap;
        if (tries >= 1 && remaining < 4000) break;
        const ms = Math.max(4000, Math.min(perAttemptCap, remaining > 0 ? remaining : perAttemptCap));
        const own = AbortSignal.timeout(ms);
        attemptSignal = cancelSignal ? AbortSignal.any([own, cancelSignal]) : own;
        attemptTimeoutMs = ms;
      } else if (tries >= 1) {
        const remaining = totalBudget ? totalBudget - (Date.now() - startedAt) : 60000;
        if (remaining < Math.min(8000, Math.max(1500, Math.round((timeoutMs || 60000) * 0.2)))) break;
        const ms = Math.min(timeoutMs > 0 ? timeoutMs : 60000, remaining);
        const own = AbortSignal.timeout(ms);
        attemptSignal = cancelSignal ? AbortSignal.any([own, cancelSignal]) : own;
        attemptTimeoutMs = ms;
      }
      tries += 1;
      const paceKey = pacerKeyForConnection(pick.conn);
      const modelKey = `${paceKey}:${pick.model}`;
      try {
        await this.pacer.waitTurn({ key: paceKey, signal: attemptSignal });
        const adapter = this.adapter({ ...pick.conn, models: [{ id: pick.model }] });
        const sendImages = pick.conn.provider === 'deepseek' ? [] : images;
        let result;
        try {
          result = await adapter.complete({ prompt, system, json, model: pick.model, images: sendImages, tools, toolChoice, requireTools, signal: attemptSignal, timeoutMs: attemptTimeoutMs, ...(defaultMaxTokens > 0 ? { maxTokens: defaultMaxTokens } : {}) });
        } catch (imgErr) {
          const msg = String(imgErr?.message || '');
          if (sendImages?.length && (imgErr?.status === 400 || /image|vision|multimodal|media|content.*string/i.test(msg))) {
            await this.pacer.waitTurn({ key: paceKey, signal: attemptSignal });
            result = await adapter.complete({ prompt, system, json, model: pick.model, images: [], tools, toolChoice, requireTools, signal: attemptSignal, timeoutMs: attemptTimeoutMs, ...(defaultMaxTokens > 0 ? { maxTokens: defaultMaxTokens } : {}) });
          } else {
            throw imgErr;
          }
        }
        this.pacer.noteSuccess(paceKey);
        this.rateTracker.recordCall(paceKey, modelKey, {
          ok: true,
          durationMs: result?.durationMs || 0,
          tokens: result?.tokens || estimatedTokens,
          rateLimits: result?.rateLimits || null,
        });
        this.markModelVerified(pick.conn.id, pick.model, result);
        if (pick.budgetNotice) {
          result.budgetNotice = pick.budgetNotice;
        }
        if (tries > 1) {
          result.fallbackFrom = errors[0]?.split(':')[0] || null;
          result.fallbackReason = providerErrors[0]?.code || 'FALLBACK';
        }
        return result;
      } catch (err) {
        if (err?.code === 'AI_CANCELLED') throw err;
        const inferredClass = classifyProviderError(err, err?.status || 0, err?.headers || null);
        const cls = inferredClass.code === 'QUOTA_EXHAUSTED' ? inferredClass : (err.classify || inferredClass);
        const retryAfterMs = Number(cls.retryAfterMs || err?.retryAfterMs || 0);
        const errText = String(err?.message || cls.user || '');
        const isAccountOutOfBalance = Number(err?.status || 0) === 402
          || /insufficient[_ -]?(?:balance|credit)|out of credits|no credits remaining|billing[_ -]?(?:hard[_ -]?limit|disabled)/i.test(errText)
          || /more than your balance|needs about \$[0-9]|top[ -]?up|complete a quest|low[_ -]?balance|agent_low_balance/i.test(errText);
        this.rateTracker.recordCall(paceKey, modelKey, { ok: false, durationMs: 0, tokens: 0, rateLimits: cls.rateLimits || null });
        // Half-Open Circuit Breaker cooldowns:
        // - 10 min for transient 503 / rate-limit errors (so S/A models automatically probe after 10 min)
        // - 15 min for QUOTA_EXHAUSTED / account invalidation (recovering top S/A model after 15 min)
        const errStatus = Number(err?.status || 0);
        const isToolGenFailed = cls.code === 'TOOL_GENERATION_FAILED' || errStatus === 422;
        const isTransientOutage = cls.code === 'RATE_LIMITED'
          || errStatus === 429
          || errStatus === 503
          || isToolGenFailed
          || cls.code === 'PROVIDER_TEMPORARY_ERROR'
          || cls.code === 'TIMEOUT'
          || cls.code === 'NETWORK_ERROR';
        if (cls.code === 'RATE_LIMITED' || errStatus === 429) {
          const cdMs = retryAfterMs > 0 ? retryAfterMs : COOLDOWN_TRANSIENT_MS;
          this.pacer.noteRateLimit(modelKey, err);
          this.rateTracker.setCooldown(modelKey, { retryAfterMs: cdMs, reason: 'rate_limit', source: retryAfterMs ? 'retry-after' : 'default-10m' });
          this.markModelQuotaCooldown(pick.conn.id, pick.model, cdMs, 'rate_limit');
        } else if (isTransientOutage && !isLockedSelection && !st.lockPreferredModel) {
          const isFlashTempBlip = cls.code === 'PROVIDER_TEMPORARY_ERROR'
            && errStatus !== 503
            && errStatus !== 429
            && !retryAfterMs
            && /flash/i.test(String(pick.model || ''))
            && !/lite/i.test(String(pick.model || ''));
          const useShortCd = isFlashTempBlip || isToolGenFailed;
          const cdMs = retryAfterMs > 0
            ? retryAfterMs
            : (useShortCd ? COOLDOWN_FLASH_TEMP_MS : COOLDOWN_TRANSIENT_MS);
          const cdReason = isToolGenFailed ? 'tool_gen_failed' : (isFlashTempBlip ? 'flash_temp' : 'transient_503');
          const cdSource = retryAfterMs > 0 ? 'retry-after' : (isToolGenFailed ? 'tool-gen-90s' : (isFlashTempBlip ? 'flash-temp-90s' : 'default-10m'));
          this.rateTracker.setCooldown(modelKey, { retryAfterMs: cdMs, reason: cdReason, source: cdSource });
          this.markModelQuotaCooldown(pick.conn.id, pick.model, cdMs, cdReason);
        }
        if (cls.code === 'QUOTA_EXHAUSTED' || cls.code === 'RATE_LIMITED' || isAccountOutOfBalance) {
          const cdMs = retryAfterMs > 0 ? retryAfterMs : (cls.code === 'RATE_LIMITED' ? COOLDOWN_TRANSIENT_MS : COOLDOWN_QUOTA_MS);
          this.markModelQuotaCooldown(pick.conn.id, pick.model, cdMs, isAccountOutOfBalance ? 'model_quota_probe' : 'model_quota');
          const triedSet = attemptedLowerTierByConn.get(pick.conn.id) || new Set();
          triedSet.add(pick.model);
          attemptedLowerTierByConn.set(pick.conn.id, triedSet);

          // v1.44.0: Before dropping a key on quota/balance/rate exhaustion, probe up to 2 randomized
          // fallback models at 2 distinct lower strength tiers on the SAME key (non-locked only).
          let scheduledExtra = false;
          if (!isLockedSelection && !st.lockPreferredModel) {
            const alreadyQueued = Number(quotaFallbackQueuedByConn.get(pick.conn.id) || 0);
            const remainingBudget = Math.max(0, 2 - alreadyQueued);
            if (remainingBudget > 0) {
              const state = this.state();
              const connection = state.connections.find((c) => c.id === pick.conn.id);
              const enforceStrongProbe = (effectivePreferredTier === 'strong' || preferStrongModel === true || isPlanningTask(task) || ((isAgentStrengthTask(task) || requireTools) && normalizeAutoTier(st.autoTier) === 'max' && allowModelEscalation !== false)) && !isLockedSelection && !st.lockPreferredModel && callerLockModel !== true;
              const extraProbes = connection
                ? pickLowerTierQuotaFallbacks(connection, pick.model, {
                    maxCount: remainingBudget,
                    excludeModels: new Set([...triedSet, ...[...queuedKeys].filter((k) => k.startsWith(`${pick.conn.id}:`)).map((k) => k.slice(pick.conn.id.length + 1))]),
                    requireTools,
                  }).filter((m) => !enforceStrongProbe || !isWeakCodingModel(m.id))
                : [];
              if (extraProbes.length > 0) {
                const entry = catalogEntry(pick.conn.provider);
                const tierLabel = pick.pricingTier || pick.conn.pricingTier || mapPricingTier(entry?.tier, { isLocal: pick.conn.provider === 'ollama' });
                const newPicks = extraProbes.map((m) => ({
                  conn: pick.conn,
                  model: m.id,
                  family: m.family || inferFamily(m.id),
                  tier: modelTier(m.id),
                  tierRank: modelTierRank(m.id),
                  pricingTier: tierLabel,
                  isPaid: pick.isPaid,
                  verified: m.verified === true,
                  tools: modelSupportsTools(m, { provider: pick.conn.provider }),
                  circuitState: 'HALF_OPEN',
                  ref: `${pick.conn.provider}:${m.id}`,
                  ewma: this.rateTracker.ewmaFor(`${paceKey}:${m.id}`),
                  budgetNotice: isAgentStrengthTask(task) ? budgetNoticeForModel(m.id) : null,
                  score: 1,
                  isQuotaLowerTierProbe: true,
                }));
                for (const np of newPicks) queuedKeys.add(`${np.conn.id}:${np.model}`);
                picks.splice(idx + 1, 0, ...newPicks);
                quotaFallbackQueuedByConn.set(pick.conn.id, alreadyQueued + newPicks.length);
                scheduledExtra = true;
              }
            }
          }

          const hasPendingSameConn = picks.slice(idx + 1).some((p) => p.conn.id === pick.conn.id && !badConnections.has(p.conn.id));
          if (cls.code === 'QUOTA_EXHAUSTED' || isAccountOutOfBalance) {
            if (!scheduledExtra && !hasPendingSameConn) {
              const state = this.state();
              const connection = state.connections.find((c) => c.id === pick.conn.id);
              if (connection) {
                connection.lastError = 'Quota exhausted';
                connection.healthState = 'QUOTA_EXCEEDED';
                connection.quotaCooldownUntil = Math.max(Number(connection.quotaCooldownUntil || 0), Date.now() + cdMs);
                this.save(state);
              }
              badConnections.add(pick.conn.id);
            }
          }
        }
        seenClasses.add(cls.code);
        const providerError = {
          provider: pick.conn.provider,
          connectionId: pick.conn.id,
          model: pick.model,
          code: cls.code,
          status: Number(err?.status || 0) || null,
          ...(retryAfterMs > 0 ? { retryAfterMs } : {}),
          message: String(cls.user || err?.message || 'Provider request failed').slice(0, 240),
        };
        providerErrors.push(providerError);
        errors.push(`${pick.conn.provider}/${pick.model}: ${cls.user}`);
        this.markError(pick.conn.id, cls.user, cls.code === 'INVALID_CREDENTIAL' ? 'INVALID' : 'ERROR', cls.code);
        if (isLockedSelection) {
          const lockedExhausted = cls.code === 'QUOTA_EXHAUSTED'
            || cls.code === 'RATE_LIMITED'
            || errStatus === 402
            || errStatus === 429
            || isAccountOutOfBalance;
          const reasonCode = isAccountOutOfBalance
            ? 'QUOTA_EXHAUSTED'
            : (cls.code || (errStatus === 429 ? 'RATE_LIMITED' : (errStatus === 402 ? 'QUOTA_EXHAUSTED' : 'MODEL_ERROR')));
          const toolUnsupportedLocked = err?.code === 'MODEL_TOOL_CALLING_UNSUPPORTED'
            || cls.code === 'MODEL_TOOL_CALLING_UNSUPPORTED'
            || (requireTools && errStatus === 400 && /tool|function/i.test(String(err?.message || '')));
          if (toolUnsupportedLocked) this.markModelToolsUnsupported(pick.conn.id, pick.model);
          if (cls.code === 'MODEL_OR_ENDPOINT_UNAVAILABLE') this.markModelUnavailable(pick.conn.id, pick.model);
          throw makeLockedError({
            ref: `${pick.conn.provider}:${pick.model}`,
            model: pick.model,
            provider: pick.conn.provider,
            providerName: pick.conn.displayName || catalogEntry(pick.conn.provider)?.name || pick.conn.provider,
            reasonCode: toolUnsupportedLocked ? 'MODEL_TOOL_CALLING_UNSUPPORTED' : reasonCode,
            detail: String(cls.user || err?.message || '').slice(0, 220),
            retryAfterMs,
            exhausted: lockedExhausted,
            providerFailures: providerErrors,
          });
        }
        if (cls.code === 'MODEL_OR_ENDPOINT_UNAVAILABLE') {
          this.markModelUnavailable(pick.conn.id, pick.model);
          const nowDisc = Date.now();
          const lastDiscTry = Number(this._autoDiscoverAttemptedAt.get(pick.conn.id) || 0);
          if (!badConnections.has(pick.conn.id) && (nowDisc - lastDiscTry) >= AUTO_DISCOVER_COOLDOWN_MS) {
            this._autoDiscoverAttemptedAt.set(pick.conn.id, nowDisc);
            try {
              const liveModels = await this.discover(pick.conn, { force: true, allowFallback: false });
              const enforceStrongNow = (isAgentStrengthTask(task) || requireTools) && !isLockedSelection && !st.lockPreferredModel;
              for (const m of normalizeModelsState(liveModels)) {
                if (!isChatCapableModelId(m.id) || m.deprecated || !isModelUsableNow(m)) continue;
                if (m.id === pick.model) continue;
                if (enforceStrongNow && isWeakCodingModel(m.id)) continue;
                if (requireTools && !modelSupportsTools(m, { provider: pick.conn.provider })) continue;
                const bk = `${pick.conn.id}:${m.id}`;
                if (!queuedKeys.has(bk)) {
                  queuedKeys.add(bk);
                  picks.push({
                    conn: this.state().connections.find((c) => c.id === pick.conn.id) || pick.conn,
                    model: m.id,
                    family: m.family || inferFamily(m.id),
                    tier: modelTier(m.id),
                    tierRank: modelTierRank(m.id),
                    pricingTier: pick.pricingTier,
                    isPaid: pick.isPaid,
                    verified: m.verified === true,
                    tools: modelSupportsTools(m, { provider: pick.conn.provider }),
                    circuitState: 'CLOSED',
                    ref: `${pick.conn.provider}:${m.id}`,
                    ewma: null,
                    budgetNotice: isAgentStrengthTask(task) ? budgetNoticeForModel(m.id) : null,
                    score: 10,
                  });
                }
              }
            } catch { /* fall through to existing backups */ }
          }
          const freshConn = this.state().connections.find((c) => c.id === pick.conn.id) || pick.conn;
          const freshModels = normalizeModelsState(freshConn.models);
          const enforceStrongBackup = (effectivePreferredTier === 'strong' || preferStrongModel === true || isPlanningTask(task) || ((isAgentStrengthTask(task) || requireTools) && normalizeAutoTier(st.autoTier) === 'max' && allowModelEscalation !== false)) && !isLockedSelection && !st.lockPreferredModel && callerLockModel !== true;
          for (const backup of sameConnectionBackups({ ...pick, conn: freshConn }, preferred, level)) {
            if (enforceStrongBackup && isWeakCodingModel(backup.model)) continue;
            if (requireTools && !isToolCallingModelId(backup.model, { provider: freshConn.provider })) continue;
            const bm = freshModels.find((m) => m.id === backup.model);
            if (bm && !isModelUsableNow(bm)) continue;
            const bk = `${backup.conn.id}:${backup.model}`;
            if (!queuedKeys.has(bk) && !badConnections.has(backup.conn.id)) {
              queuedKeys.add(bk);
              picks.push(backup);
            }
          }
        }
        const errMsgStr = String(err?.message || '');
        const invalidKey400 = (errStatus === 400 || /\bHTTP 400\b/.test(errMsgStr))
          && /api[\s_-]*key[\s_-]*not[\s_-]*valid|api_key_invalid|invalid[\s_-]*api[\s_-]*key|invalid_api_key/i.test(errMsgStr);
        if (cls.code === 'INVALID_CREDENTIAL' || invalidKey400) {
          badConnections.add(pick.conn.id);
          seenClasses.add('INVALID_CREDENTIAL');
          this.markError?.(pick.conn.id, errMsgStr || 'Invalid API key', 'INVALID', 'INVALID_CREDENTIAL');
          continue;
        }
        if (cls.code === 'PERMISSION_DENIED') {
          badConnections.add(pick.conn.id);
          this.markError?.(pick.conn.id, errMsgStr || 'Permission denied', 'INVALID', 'PERMISSION_DENIED');
          continue;
        }
        const toolUnsupported = err?.code === 'MODEL_TOOL_CALLING_UNSUPPORTED'
          || cls.code === 'MODEL_TOOL_CALLING_UNSUPPORTED'
          || (requireTools && errStatus === 400 && /tool|function/i.test(errMsgStr));
        if (toolUnsupported) {
          this.markModelToolsUnsupported(pick.conn.id, pick.model);
          continue;
        }
        const invalidModel400 = (errStatus === 400 || /\bHTTP 400\b/.test(errMsgStr))
          && /invalid_model|invalid model|model[_\s-]*not[_\s-]*found|unknown model|unsupported model|does not exist/i.test(errMsgStr);
        if (invalidModel400) {
          this.markModelUnavailable?.(pick.conn.id, pick.model, COOLDOWN_QUOTA_MS);
          continue;
        }
        if (errStatus === 400 || /\bHTTP 400\b/.test(errMsgStr)) break;
        if (tries === 1 && isLockedSelection && !isTransient(cls.code) && cls.code !== 'MODEL_OR_ENDPOINT_UNAVAILABLE') break;
        continue;
      }
    }

    const finalCode = seenClasses.has('QUOTA_EXHAUSTED')
      ? 'AI_QUOTA'
      : seenClasses.has('RATE_LIMITED')
        ? 'AI_RATE_LIMIT'
      : seenClasses.has('INVALID_CREDENTIAL') || seenClasses.has('PERMISSION_DENIED')
        ? 'AI_AUTH'
        : seenClasses.has('MODEL_OR_ENDPOINT_UNAVAILABLE')
          ? 'AI_MODEL_UNAVAILABLE'
          : 'AI_UNAVAILABLE';
    const maxRetryAfterMs = providerErrors.reduce((m, e) => Math.max(m, Number(e.retryAfterMs || 0)), 0);
    throw Object.assign(new Error(errors.join(' | ') || 'No verified AI model is available'), {
      code: finalCode,
      providerErrors: errors,
      providerFailures: providerErrors,
      provider: providerErrors.length === 1 ? providerErrors[0].provider : null,
      allProvidersExhausted: true,
      ...(maxRetryAfterMs > 0 ? { retryAfterMs: maxRetryAfterMs } : {}),
    });
  }

  markModelVerified(connectionId, modelId) {
    const st = this.state();
    const row = st.connections.find((c) => c.id === connectionId);
    if (!row) return;
    row.models = normalizeModelsState(row.models);
    let m = row.models.find((x) => (x.id || x) === modelId);
    if (!m && modelId) {
      m = { id: modelId, family: inferFamily(modelId), verified: false, available: true };
      row.models.push(m);
    }
    const nowIso = new Date().toISOString();
    if (m && typeof m === 'object') {
      m.verified = true;
      m.available = true;
      m.deprecated = false;
      m.circuitState = 'CLOSED';
      delete m.unavailableUntil;
      delete m.quotaCooldownUntil;
      delete m.quotaCooldownReason;
      m.lastVerified = nowIso;
    }
    row.status = 'VERIFIED';
    row.healthState = 'HEALTHY';
    row.circuitState = 'CLOSED';
    row.lastVerified = nowIso;
    row.lastError = null;
    delete row.quotaCooldownUntil;
    row.cacheAt = nowIso;
    if (Array.isArray(row.keys)) {
      const k = row.keys.find((x) => x.ref === row.credentialRef);
      if (k) { k.lastVerified = nowIso; k.fail401Count = 0; k.revoked = false; }
    }
    this.save(st);
  }

  markModelQuotaCooldown(connectionId, modelId, durationMs = COOLDOWN_TRANSIENT_MS, reason = 'rate_limit') {
    const st = this.state();
    const row = st.connections.find((c) => c.id === connectionId);
    if (!row) return;
    row.models = normalizeModelsState(row.models);
    let m = row.models.find((x) => (x.id || x) === modelId);
    if (!m && modelId) {
      m = { id: modelId, family: inferFamily(modelId), available: true, verified: false };
      row.models.push(m);
    }
    const safeMs = Math.max(1000, Math.min(60 * 60 * 1000, Number(durationMs || COOLDOWN_TRANSIENT_MS)));
    if (m && typeof m === 'object') {
      m.quotaCooldownUntil = Date.now() + safeMs;
      m.quotaCooldownReason = reason;
      m.circuitState = 'OPEN';
      this.save(st);
    }
  }

  markModelUnavailable(connectionId, modelId, durationMs = COOLDOWN_QUOTA_MS) {
    const st = this.state();
    const row = st.connections.find((c) => c.id === connectionId);
    if (!row) return;
    row.models = normalizeModelsState(row.models);
    let m = row.models.find((x) => (x.id || x) === modelId);
    if (!m && modelId) {
      m = { id: modelId, family: inferFamily(modelId), available: false, verified: false };
      row.models.push(m);
    }
    const safeMs = Math.max(60_000, Math.min(60 * 60 * 1000, Number(durationMs || COOLDOWN_QUOTA_MS)));
    if (m && typeof m === 'object') {
      m.available = false;
      m.verified = false;
      m.unavailableUntil = Date.now() + safeMs;
      m.circuitState = 'OPEN';
      this.save(st);
    }
  }

  markModelToolsUnsupported(connectionId, modelId) {
    const st = this.state();
    const row = st.connections.find((c) => c.id === connectionId);
    if (!row) return;
    row.models = normalizeModelsState(row.models);
    let m = row.models.find((x) => (x.id || x) === modelId);
    if (!m && modelId) {
      m = { id: modelId, family: inferFamily(modelId), available: true, verified: false };
      row.models.push(m);
    }
    if (m && typeof m === 'object') {
      const testedAt = new Date().toISOString();
      m.probedCapabilities = { ...(m.probedCapabilities || {}), tools: false, testedAt };
      m.capabilities = { ...(m.capabilities || {}), tools: { value: false, source: 'probed', testedAt } };
      this.save(st);
    }
  }

  markError(id, message, status = 'ERROR', errorCode = '') {
    const st = this.state();
    const row = st.connections.find((c) => c.id === id);
    if (!row) return;
    row.lastError = String(message || '').slice(0, 240);
    row.lastErrorCode = errorCode || row.lastErrorCode || '';
    if (status === 'INVALID') {
      row.status = 'INVALID';
      row.healthState = 'AUTH_ERROR';
    } else if (errorCode) {
      row.healthState = mapErrorToHealthState(errorCode);
    }
    if ((errorCode === 'INVALID_CREDENTIAL' || errorCode === 'PERMISSION_DENIED') && Array.isArray(row.keys)) {
      const k = row.keys.find((x) => x.ref === row.credentialRef);
      if (k) {
        k.fail401Count = Number(k.fail401Count || 0) + 1;
        if (k.fail401Count >= 2) k.revoked = true;
      }
    }
    this.save(st);
  }

  usageSummary() {
    const byProvider = [];
    let totalCalls = 0;
    let totalTokens = 0;
    let measuredTokens = 0;
    let unknownCalls = 0;
    try {
      const rows = this.db.all('SELECT provider, model, COUNT(*) as calls, SUM(CASE WHEN success=1 THEN 1 ELSE 0 END) as okCalls, SUM(COALESCE(tokens,0)) as tokens, SUM(CASE WHEN tokens IS NOT NULL AND tokens > 0 THEN 1 ELSE 0 END) as measuredCalls, AVG(COALESCE(duration_ms,0)) as avgMs FROM ai_requests GROUP BY provider, model ORDER BY calls DESC LIMIT 50');
      for (const r of rows || []) {
        const calls = Number(r.calls || 0);
        const tokens = Number(r.tokens || 0);
        const mCalls = Number(r.measuredCalls || 0);
        totalCalls += calls;
        totalTokens += tokens;
        measuredTokens += mCalls > 0 ? tokens : 0;
        unknownCalls += Math.max(0, calls - mCalls);
        byProvider.push({
          provider: r.provider || 'unknown',
          model: r.model || 'unknown',
          calls,
          okCalls: Number(r.okCalls || 0),
          tokens,
          tokenSource: mCalls === calls && calls > 0 ? 'measured' : (mCalls > 0 ? 'mixed' : 'unknown'),
          avgLatencyMs: Math.round(Number(r.avgMs || 0)),
        });
      }
    } catch {}
    return {
      totalCalls,
      totalTokens,
      measuredTokens,
      unknownCalls,
      tokenSource: totalCalls === 0 ? 'unknown' : (unknownCalls === 0 ? 'measured' : (measuredTokens > 0 ? 'mixed' : 'unknown')),
      byProvider,
      shadowRecommendations: this.rateTracker.getShadowLog(),
    };
  }

  exportEncryptedBackup(passphrase) {
    const st = this.state();
    const metadata = {
      routingMode: st.routingMode,
      allowPaidFallback: st.allowPaidFallback,
      preferredProvider: st.preferredProvider,
      preferredModels: st.preferredModels,
      connections: (st.connections || []).map((c) => ({
        id: c.id,
        provider: c.provider,
        displayName: c.displayName,
        credentialRef: c.credentialRef,
        baseUrl: c.baseUrl,
        pricingTier: c.pricingTier,
        privacyClass: c.privacyClass,
        allowPrivateLan: c.allowPrivateLan,
        isPersonalAiHub: c.isPersonalAiHub,
        keys: c.keys || [],
        models: c.models || [],
      })),
    };
    return this.vault.exportEncryptedBackup(passphrase, metadata);
  }

  importEncryptedBackup(backup, passphrase, { merge = true } = {}) {
    const res = this.vault.importEncryptedBackup(backup, passphrase, { merge });
    const st = this.state();
    const meta = res.metadata || {};
    if (Array.isArray(meta.connections)) {
      if (!merge) st.connections = [];
      for (const c of meta.connections) {
        if (!c?.id || !c?.provider) continue;
        const idx = st.connections.findIndex((x) => x.id === c.id);
        if (idx >= 0) st.connections[idx] = { ...st.connections[idx], ...c };
        else st.connections.push({ ...c, status: 'CONNECTED', healthState: 'CONNECTED' });
      }
    }
    if (meta.routingMode && ROUTING_MODES.includes(meta.routingMode)) st.routingMode = meta.routingMode;
    if (typeof meta.allowPaidFallback === 'boolean') st.allowPaidFallback = meta.allowPaidFallback;
    if (meta.preferredProvider) st.preferredProvider = meta.preferredProvider;
    if (Array.isArray(meta.preferredModels)) {
      st.preferredModels = normalizePreferredModels(meta.preferredModels);
      st.preferredModel = st.preferredModels[0] || '';
    }
    this.syncLegacyKeys(st);
    this.save(st);
    return { ok: true, importedKeys: res.imported, connections: st.connections.length };
  }
}

function isModelUsableNow(m) {
  if (!m || typeof m !== 'object') return true;
  if (m.available !== false) return true;
  if (m.unavailableUntil && Date.now() >= Number(m.unavailableUntil)) return true;
  return false;
}

function normalizeModelsState(models) {
  if (Array.isArray(models)) return models.map((m) => typeof m === 'string' ? { id: m, family: inferFamily(m), verified: false } : (m && typeof m === 'object' ? { ...m } : null)).filter((m) => m?.id);
  if (models && typeof models === 'object' && models.id) return [{ ...models }];
  return [];
}

function normalizePreferredModels(models) {
  if (!Array.isArray(models)) return models ? [String(models)] : [];
  return models.filter(Boolean).map(String).slice(0, 2);
}

function normalizeHubState(raw) {
  const st = { ...raw };
  st.mode = 'SELECTED';
  st.routingMode = ROUTING_MODES.includes(String(st.routingMode || '').toUpperCase()) ? String(st.routingMode).toUpperCase() : 'AUTO';
  st.autoTier = normalizeAutoTier(st.autoTier);
  st.freeOnly = Boolean(st.freeOnly);
  st.lockPreferredModel = Boolean(st.lockPreferredModel);
  st.allowPaidFallback = st.freeOnly ? false : (typeof st.allowPaidFallback === 'boolean' ? st.allowPaidFallback : true);
  st.allowSensitiveOnTrainingProviders = Boolean(st.allowSensitiveOnTrainingProviders);
  st.preferredProvider = st.preferredProvider && st.preferredProvider !== 'AUTO' ? String(st.preferredProvider) : '';
  st.preferredModels = normalizePreferredModels(st.preferredModels || (st.preferredModel && st.preferredModel !== 'AUTO' ? [st.preferredModel] : []));
  st.preferredModel = st.preferredModels[0] || '';
  st.connections = Array.isArray(st.connections) ? st.connections.map((c) => ({ ...c, models: normalizeModelsState(c.models) })) : [];
  return st;
}

/**
 * Pick up to `maxCount` (default 2) randomized chat-capable fallback models at distinct lower
 * strength tiers on the same connection so a quota/balance error on a flagship model never
 * prematurely marks the whole key unusable while mid/light models still work.
 */
export function pickLowerTierQuotaFallbacks(connection, failedModelId, { maxCount = 2, excludeModels = new Set(), requireTools = false, rng = Math.random } = {}) {
  const nowTs = Date.now();
  const failedRank = modelTierRank(failedModelId);
  const excl = new Set([...excludeModels].map((x) => String(x || '').toLowerCase()));
  excl.add(String(failedModelId || '').toLowerCase());
  const pool = normalizeModelsState(connection?.models).filter((m) => (
    m?.id
    && !excl.has(String(m.id).toLowerCase())
    && isChatCapableModelId(m.id)
    && !m.deprecated
    && !isLastResortModel(m.id)
    && isModelUsableNow(m)
    && !(Number(m.quotaCooldownUntil || 0) > nowTs)
    && (!requireTools || modelSupportsTools(m, { provider: connection?.provider }))
  ));
  if (!pool.length) return [];

  // Group strictly lower-tier models first (e.g. S -> A, B, C; A -> B, C; B -> C)
  const lowerTiers = new Map();
  const fallbackOther = [];
  for (const m of pool) {
    const r = modelTierRank(m.id);
    if (r < failedRank) {
      if (!lowerTiers.has(r)) lowerTiers.set(r, []);
      lowerTiers.get(r).push(m);
    } else {
      fallbackOther.push(m);
    }
  }
  const pickRand = (arr) => arr[Math.floor(Math.max(0, Math.min(0.999999, rng())) * arr.length)];
  const out = [];
  const usedIds = new Set();
  const tierRanksDesc = [...lowerTiers.keys()].sort((a, b) => b - a);
  // Shuffle distinct lower tiers so the 2 fallback probes sample 2 random lower levels.
  for (let i = tierRanksDesc.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.max(0, Math.min(0.999999, rng())) * (i + 1));
    [tierRanksDesc[i], tierRanksDesc[j]] = [tierRanksDesc[j], tierRanksDesc[i]];
  }
  for (const r of tierRanksDesc) {
    if (out.length >= maxCount) break;
    const chosen = pickRand(lowerTiers.get(r));
    if (chosen && !usedIds.has(chosen.id.toLowerCase())) {
      out.push(chosen);
      usedIds.add(chosen.id.toLowerCase());
    }
  }
  // If fewer than maxCount distinct lower tiers exist, pick another random unused lower/chat model
  const leftovers = pool.filter((m) => !usedIds.has(m.id.toLowerCase()));
  while (out.length < maxCount && leftovers.length > 0) {
    const idx = Math.floor(Math.max(0, Math.min(0.999999, rng())) * leftovers.length);
    const [chosen] = leftovers.splice(idx, 1);
    if (chosen && !usedIds.has(chosen.id.toLowerCase())) {
      out.push(chosen);
      usedIds.add(chosen.id.toLowerCase());
    }
  }
  return out;
}

function firstModel(conn) {
  const models = normalizeModelsState(conn.models).filter((m) => isChatCapableModelId(m?.id));
  const pool = models.length ? models : normalizeModelsState(conn.models);
  return pool.find((m) => m?.verified === true && !m.deprecated)?.id || pool[0]?.id || '';
}

function normalizeModels(raw, provider) {
  return (raw || []).map((m) => {
    const id = String(typeof m === 'string' ? m : (m.id || m.name || '')).replace(/^models\//, '');
    if (!id || !isChatCapableModelId(id)) return null;
    return {
      id,
      displayName: typeof m === 'object' ? (m.displayName || id) : id,
      family: inferFamily(id),
      available: true,
      verified: false,
      capabilities: normalizeCaps(m, id, provider),
      contextWindow: typeof m === 'object' ? (m.context_length || m.inputTokenLimit || null) : null,
      lastVerified: null,
      source: 'discovery',
    };
  }).filter(Boolean).sort((a, b) => scoreModel(b, 'medium') - scoreModel(a, 'medium')).slice(0, 48);
}

function normalizeCaps(meta, id, provider) {
  const text = JSON.stringify(meta || '').toLowerCase(); const n = id.toLowerCase();
  const chatOk = isChatCapableModelId(id);
  return {
    chat: chatOk, text_generation: chatOk,
    coding: chatOk && /code|gpt|claude|gemini|deepseek|grok|llama|mistral|qwen/.test(n) ? true : 'unknown',
    reasoning: chatOk && /reason|think|pro|opus|sonnet|o[1-9]|grok/.test(n) ? true : 'unknown',
    vision: chatOk && (/vision|gpt-4o|gemini|claude|grok/.test(n) || /image/.test(text)) ? true : 'unknown',
    tools: /tool|function/.test(text) ? true : 'unknown', streaming: 'unknown', function_calling: /tool|function/.test(text) ? true : 'unknown',
    long_context: Number(meta?.context_length || meta?.inputTokenLimit || 0) >= 100000 ? true : 'unknown', structured_output: provider === 'openai' || /json/.test(text) ? 'unknown' : 'unknown',
  };
}

function orderProbeModels(models, explicitModel = '') {
  const out = [];
  const seen = new Set();
  const push = (id) => {
    const clean = String(id || '').trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    out.push(clean);
  };
  if (explicitModel) push(explicitModel);
  const autoId = preferAutoModel(models);
  if (autoId) push(autoId);
  const chatOnly = [...models].filter((m) => isChatCapableModelId(m?.id || m));
  // Always probe BOTH the strongest tier tool-calling model AND the lightest chat model (max 2 calls).
  const strongest = [...chatOnly].sort((a, b) => compareModelsForTask(a, b, { task: 'AGENT_CREATE' }));
  const lightest = [...chatOnly].sort((a, b) => modelTierRank(a?.id || a) - modelTierRank(b?.id || b));
  if (strongest[0]) push(strongest[0]?.id || strongest[0]);
  if (lightest[0]) push(lightest[0]?.id || lightest[0]);
  for (const m of strongest) push(m?.id || m);
  for (const m of lightest) push(m?.id || m);
  if (!out.length && models[0]) push(models[0]?.id || models[0]);
  return out;
}

function selectProbeModel(models) {
  return orderProbeModels(models)[0];
}

function scoreModel(model, level, { routingMode = 'AUTO', pricingTier = 'UNKNOWN', ewma = null, requireTools = false, provider = '' } = {}) {
  const n = String(model.id || '').toLowerCase();
  const prov = String(provider || model.provider || '').toLowerCase();
  if (!isChatCapableModelId(n)) return -1000;
  if (requireTools && !modelSupportsTools(model, { provider: prov })) return -1000;
  let s = 50;
  if (n === 'auto') s += 100;
  const paid = isPaidTier(pricingTier);
  const freeLike = pricingTier === 'FREE FOREVER' || pricingTier === 'FREE TIER' || pricingTier === 'TRIAL' || pricingTier === 'LOCAL AI';

  if (requireTools && modelSupportsTools(model, { provider: prov })) {
    s += 20;
    const toolCap = model.capabilities?.tools;
    if (toolCap?.source === 'probed' && toolCap?.value === true) s += 40;
    else if (toolCap?.source === 'api' && toolCap?.value === true) s += 18;
    if (/^koboldcpp\//i.test(n)) s -= 45;
    // cohere/command-a-reasoning is strictly last-resort fallback for tool loops.
    if (/command-a-reasoning/i.test(n)) s -= 85;
  }

  // Automatic optimal model selection based on account tier (no manual model picking required).
  if (paid) {
    // Paid accounts: prefer flagship coding & tool-calling models.
    if (/claude-(?:4|3\.7|3\.5)-sonnet|claude-sonnet-4|gpt-5|gpt-4\.1|gpt-4o(?!-mini)|gemini-2\.5-pro|deepseek-(?:v4|chat)|grok-(?:4|3)|devstral|codestral|qwen3-coder/.test(n)) s += 38;
    else if (/opus|sonnet|pro|reasoning|reason|gpt-4/.test(n)) s += 24;
    if (/flash-lite|nano|mini|small|lite/.test(n) && level === 'high') s -= 15;
  } else if (freeLike) {
    // Free/trial/local accounts: prefer fast, reliable, generous-quota tool-calling models.
    if (/gemini-2\.5-flash(?!-lite)|gemini-2\.0-flash|gpt-4o-mini|qwen3|qwen2\.5-coder|llama-3\.3-70b|mistral-small|devstral|deepseek-chat|deepseek-v3|gpt-oss-120b/.test(n)) s += 34;
    else if (/flash(?!-lite)|coder|70b|32b|24b|14b|12b|8b|mini|small/.test(n)) s += 18;
    if (/ultra|405b|550b|omni|exp|preview/.test(n)) s -= 18;
  }
  if (requireTools && level === 'high' && /(?:^|[\/\-_:.])(flash-lite|nano|lite)(?:$|[\/\-_:.])/.test(n)) s -= 45;

  if (level === 'high' && /pro|reason|opus|sonnet|gpt-5|gpt-4|grok-4|deepseek-v4|codestral|devstral/.test(n)) s += 20;
  if (level === 'low' || level === 'medium') {
    if (/flash-lite|nano|mini|haiku|small|lite/.test(n)) s += 24;
    else if (/flash|codestral|8b|12b|14b|24b|30b|35b/.test(n)) s += 16;
    if (/550b|405b|ultra|omni/.test(n)) s -= 14;
  }
  if (model.capabilities?.coding === true || model.capabilities?.coding?.value === true) s += level === 'high' ? 10 : 2;
  if ((model.capabilities?.reasoning === true || model.capabilities?.reasoning?.value === true) && level === 'high') s += 8;
  if (/preview|exp/.test(n)) s -= 6;
  if (routingMode === 'COST_AWARE') {
    if (pricingTier === 'LOCAL AI') s += 30;
    else if (pricingTier === 'FREE FOREVER') s += 25;
    else if (pricingTier === 'FREE TIER') s += 20;
    else if (pricingTier === 'TRIAL') s += 10;
    else if (pricingTier === 'PAID') s -= 20;
  }
  if (routingMode === 'QUALITY_AWARE' && /pro|opus|sonnet|70b|120b|deepseek-v4|gpt-5/.test(n)) {
    s += 18;
  }
  if (ewma && ewma.calls > 0) {
    s -= Math.round((ewma.errorRate || 0) * 45);
    if (ewma.latencyMs != null && ewma.latencyMs < 2500) s += 16;
    else if (ewma.latencyMs != null && ewma.latencyMs < 6000) s += 10;
    else if (ewma.latencyMs != null && ewma.latencyMs > 18000) s -= 18;
    else if (ewma.latencyMs != null && ewma.latencyMs > 10000) s -= 10;
  }
  return s;
}

/**
 * Same-family-first fallback ladder: tries same model family across eligible providers first,
 * then other distinct providers, then secondary models. Preserves backward compatibility.
 */
export function sameFamilyFirstLadder(picks, max = 4) {
  if (!Array.isArray(picks) || !picks.length) return [];
  const primary = picks[0];
  const primaryFamily = primary.family || inferFamily(primary.model);
  const seen = new Set([`${primary.conn.id}:${primary.model}`]);
  const sameFamilyOtherProv = [];
  const otherFamilyOtherProv = [];
  const sameConnRest = [];

  for (let i = 1; i < picks.length; i += 1) {
    const p = picks[i];
    const key = `${p.conn.id}:${p.model}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const fam = p.family || inferFamily(p.model);
    if (p.conn.id !== primary.conn.id) {
      if (fam && fam === primaryFamily && fam !== 'unknown') sameFamilyOtherProv.push(p);
      else otherFamilyOtherProv.push(p);
    } else {
      sameConnRest.push(p);
    }
  }
  return [primary, ...sameFamilyOtherProv, ...otherFamilyOtherProv, ...sameConnRest].slice(0, Math.max(1, max));
}

export function fallbackLadder(picks, max = 3) {
  const seen = new Set();
  const firstPerConn = [];
  const rest = [];
  const usedConn = new Set();
  for (const p of picks) {
    const key = `${p.conn.id}:${p.model}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (!usedConn.has(p.conn.id)) { usedConn.add(p.conn.id); firstPerConn.push(p); } else rest.push(p);
  }
  return [...firstPerConn, ...rest].slice(0, Math.max(1, max));
}

function sameConnectionBackups(primary, preferred = [], level = 'high', max = 2) {
  const conn = primary?.conn;
  if (!conn) return [];
  const seen = new Set([primary.model]);
  const out = [];
  const push = (modelId, score = 0) => {
    if (!modelId || seen.has(modelId)) return;
    if (/embedding|moderation|image-generation|tts|transcri|audio|rerank/i.test(modelId)) return;
    seen.add(modelId);
    out.push({ conn, model: modelId, family: inferFamily(modelId), ref: `${conn.provider}:${modelId}`, score });
  };
  for (const pref of preferred || []) {
    const [prov, ...rest] = String(pref || '').split(':');
    const mid = rest.join(':');
    if (mid && (prov === conn.provider || prov === conn.id)) push(mid, 200);
  }
  const models = normalizeModelsState(conn.models).filter((m) => isModelUsableNow(m) && !m.deprecated && isChatCapableModelId(m.id));
  const verified = models.filter((m) => m.verified === true).sort((a, b) => scoreModel(b, level) - scoreModel(a, level));
  for (const m of verified) push(m.id, 150 + scoreModel(m, level));
  const others = models.filter((m) => m.verified !== true).sort((a, b) => scoreModel(b, level) - scoreModel(a, level));
  for (const m of others) push(m.id, scoreModel(m, level));
  if (conn.provider === 'gemini' && models.length === 0) {
    for (const candidate of GEMINI_MODEL_CANDIDATES) push(candidate, 10);
  }
  return out.slice(0, max);
}

class AnthropicAdapter {
  constructor(conn) { this.conn = conn; this.name = 'anthropic'; }
  async listModels() {
    const out = [];
    const seen = new Set();
    let afterId = '';
    for (let page = 0; page < 5; page += 1) {
      const qs = new URLSearchParams({ limit: '1000' });
      if (afterId) qs.set('after_id', afterId);
      const res = await fetch(`https://api.anthropic.com/v1/models?${qs.toString()}`, {
        headers: { 'x-api-key': this.conn.apiKey, 'anthropic-version': '2023-06-01' },
        signal: AbortSignal.timeout(20000),
      });
      const raw = await res.text();
      if (!res.ok) {
        const cls = classifyProviderError(raw, res.status, res.headers);
        throw Object.assign(new Error(cls.user), { classify: cls, status: res.status, headers: res.headers });
      }
      const data = JSON.parse(raw);
      for (const m of (Array.isArray(data.data) ? data.data : [])) {
        const id = String(m?.id || '').trim();
        if (!id || seen.has(id.toLowerCase())) continue;
        seen.add(id.toLowerCase());
        out.push({ id, displayName: m.display_name || id, contextWindow: m.max_input_tokens || null });
      }
      if (!data.has_more || !data.last_id) break;
      afterId = String(data.last_id);
    }
    return out;
  }
  async complete({ prompt, system, json = false, model, tools = null, toolChoice = null, signal = null, timeoutMs = 120000 }) {
    const use = model || firstModel(this.conn); if (!use) throw new Error('Anthropic has no verified model yet.'); const started = Date.now();
    const timeout = AbortSignal.timeout(timeoutMs > 0 ? timeoutMs : 120000);
    const combinedSignal = signal ? AbortSignal.any([timeout, signal]) : timeout;
    const hasTools = Array.isArray(tools) && tools.length > 0 && !json;
    const forceAnyTool = hasTools && /^(?:any|required)$/i.test(String(toolChoice || ''));
    const body = {
      model: use,
      max_tokens: 4096,
      system: system || undefined,
      ...(hasTools ? {
        tools: tools.map((t) => ({
          name: t.name,
          description: t.description || t.name,
          input_schema: t.parameters || { type: 'object', properties: {} },
        })),
        ...(forceAnyTool ? { tool_choice: { type: 'any' } } : {}),
      } : {}),
      messages: [{ role: 'user', content: json ? `${prompt}\nReturn JSON only.` : prompt }],
    };
    const res = await fetch('https://api.anthropic.com/v1/messages', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-api-key': this.conn.apiKey, 'anthropic-version': '2023-06-01' }, body: JSON.stringify(body), signal: combinedSignal });
    const raw = await res.text(); if (!res.ok) { const cls = classifyProviderError(raw, res.status, res.headers); throw Object.assign(new Error(cls.user), { classify: cls, status: res.status, headers: res.headers }); }
    const data = JSON.parse(raw);
    const toolCalls = (data.content || [])
      .filter((p) => p.type === 'tool_use' && p.name)
      .map((p) => ({ name: p.name, args: p.input || {} }));
    const rawText = (data.content || []).filter((p) => p.type === 'text').map((p) => p.text || '').join('\n');
    const text = rawText || (toolCalls.length ? JSON.stringify({ toolCalls }) : '');
    if (!text) throw new Error('Anthropic returned an empty response');
    const totalTokens = (data.usage?.input_tokens || 0) + (data.usage?.output_tokens || 0);
    return {
      text,
      ...(toolCalls.length ? { toolCalls } : {}),
      provider: 'anthropic',
      model: use,
      durationMs: Date.now() - started,
      tokens: totalTokens || null,
      usage: { promptTokens: data.usage?.input_tokens || null, completionTokens: data.usage?.output_tokens || null, totalTokens: totalTokens || null, source: totalTokens ? 'measured' : 'unknown' },
      rawMeta: { key: maskKey(this.conn.apiKey) },
    };
  }
}
