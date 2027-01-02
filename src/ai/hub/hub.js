import { PROVIDER_CATALOG, FULL_PROVIDER_CATALOG, BEST_PICKS, CATALOG_ATTRIBUTION, catalogEntry, seedModelsForProvider, mergeSeedMetadata, taskComplexity, providerFallbackModels } from './catalog.js';
import { OpenAICompatProvider, preferAutoModel, normalizeBaseUrl } from './openai-compat.js';
import { GeminiProvider, GEMINI_MODEL_CANDIDATES } from '../providers/gemini.js';
import { DeepSeekProvider } from '../providers/deepseek.js';
import { classifyProviderError, isTransient } from './errors.js';
import { maskKey } from '../../utils/mask.js';
import { CredentialVault, redactProviderSecrets, sanitizeApiKey, detectProviderKeyMismatch } from './credentials.js';
import { AIProviderPacer, pacerKeyForConnection } from './pacer.js';
import { validateBaseUrl, assertSafeEndpointHost, isPersonalAiHubEndpoint } from './url-guard.js';
import { mapLegacyConnectionStatus, mapErrorToHealthState, mapPricingTier, isPaidTier, healthBadgeMeta } from './health-status.js';
import { ProviderRateTracker, estimateTokensFromText, isPrivacyAllowed } from './rate-limiter.js';
import { mergeModelsWithSeed, inferFamily, probeModelCapabilities, isChatCapableModelId, isToolCallingModelId, modelSupportsTools } from './registry.js';
import { modelTier, modelTierRank, isAgentStrengthTask, isNonWeakQualityTask, isPlanningTask, isWeakCodingModel, isTierGapTooLarge, budgetNoticeForModel, compareModelsForTask, isLastResortModel, buildInterleavedRankedModels, AUTO_TIERS, normalizeAutoTier } from './model-strength.js';
import { createStreamChunk, normalizeMessages, normalizeModelRef, streamWithFirstByteFailover, isPreFirstByteRetryable } from '../streaming/contracts.js';
import { parseSseStream } from '../streaming/sse.js';
import { routeCandidates, classifyCooldown, isFreeModel } from './routing/index.js';
import { isUltraPremiumModel } from './routing/auto-paid.js';
import { getProviderDefinition, resolveProviderBaseUrl } from '../../shared/ai/providerDefinitions.js';
import { getCachedModels, setCachedModels, MODEL_CACHE_TTL_MS } from './model-cache.js';

function isMultiTierProvider(provider = '') {
  const p = String(provider || '').trim().toLowerCase();
  return p === 'openrouter' || p === 'gemini';
}

function isProviderFreeOptimized(st, provider = '') {
  if (!st) return false;
  if (st.freeOnly || st.aiUsageLevel === 'free') return true;
  const p = String(provider || '').trim().toLowerCase();
  if (!p) return false;
  return Boolean(st.providerFreeMode && st.providerFreeMode[p]);
}

function normalizeProviderFreeMode(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [k, v] of Object.entries(raw)) {
    const key = String(k || '').trim().toLowerCase();
    if (key) out[key] = Boolean(v);
  }
  return out;
}

function isToolCallOnlyModelId(modelId = '') {
  return /(?:^|\/)toolcall(?:[:/-]|$)/i.test(String(modelId || ''));
}

function isLegacyFreeDailyConnectionCooldown(conn) {
  if (!conn || !isMultiTierProvider(conn.provider)) return false;
  return /daily free-model|free-models-per-day|openrouter_free_tier_daily|free[_ -]?daily[_ -]?limit/i.test(String(conn.lastError || ''));
}

function getEffectiveFreeQuotaCooldownUntil(conn) {
  if (!conn) return 0;
  const direct = Number(conn.freeQuotaCooldownUntil || 0);
  const legacy = isLegacyFreeDailyConnectionCooldown(conn) ? Number(conn.quotaCooldownUntil || 0) : 0;
  return Math.max(direct, legacy);
}

function getEffectiveAccountQuotaCooldownUntil(conn) {
  if (!conn) return 0;
  if (isLegacyFreeDailyConnectionCooldown(conn)) return 0;
  return Number(conn.quotaCooldownUntil || 0);
}

function isModelBlockedByConnectionQuota(conn, modelId = '', now = Date.now()) {
  if (!conn) return 0;
  const acct = getEffectiveAccountQuotaCooldownUntil(conn);
  if (acct > now) return acct;
  if (isMultiTierProvider(conn.provider) && isFreeModel({ id: modelId }, conn.provider)) {
    const freeCd = getEffectiveFreeQuotaCooldownUntil(conn);
    if (freeCd > now) return freeCd;
  }
  return 0;
}

function connectionHasUsableFreeModels(conn, now = Date.now()) {
  if (!conn) return false;
  if (getEffectiveFreeQuotaCooldownUntil(conn) > now) return false;
  return normalizeModelsState(conn.models).some((m) => (
    m?.id
    && isChatCapableModelId(m.id)
    && !m.deprecated
    && isModelUsableNow(m)
    && !(Number(m.quotaCooldownUntil || 0) > now)
    && isFreeModel(m, conn.provider)
  ));
}

function canOtherModelsWorkOnConn(conn, failedModelId = '', now = Date.now()) {
  if (!conn) return false;
  const failed = String(failedModelId || '').trim().toLowerCase();
  return normalizeModelsState(conn.models).some((m) => (
    m?.id
    && String(m.id).trim().toLowerCase() !== failed
    && isChatCapableModelId(m.id)
    && !m.deprecated
    && isModelUsableNow(m)
    && !(Number(m.quotaCooldownUntil || 0) > now)
  ));
}

export const COOLDOWN_QUOTA_MS = 15 * 60 * 1000;
export const COOLDOWN_TRANSIENT_MS = 10 * 60 * 1000;
export const COOLDOWN_FLASH_TEMP_MS = 90 * 1000;
export const MODEL_REFRESH_TTL_MS = 24 * 60 * 60 * 1000;
const CACHE_MS = MODEL_REFRESH_TTL_MS;
const AUTO_DISCOVER_COOLDOWN_MS = 5 * 60 * 1000;
const STICKY_SESSION_TTL_MS = 30 * 60 * 1000;
const INTERACTIVE_TASKS = new Set(['USER_CHAT', 'PANEL_CHAT', 'PANEL_RECON', 'PANEL_EVAL']);
const PLANNING_FAST_TASKS = new Set(['PANEL_PLANNING', 'PANEL_BRIEF', 'PANEL_PROPOSAL', 'TEMPLATE_SELECTION']);
const TOOL_CALLING_TASKS = new Set(['AGENT_CREATE', 'AGENT_EDIT', 'AGENT_REPAIR', 'AGENT_LOOP', 'AGENT_EXPLORER', 'IMPROVE', 'CODING', 'DEBUGGING', 'ARCHITECTURE', 'SECURITY']);
const ROUTING_MODES = ['AUTO', 'MANUAL'];
function normalizeRoutingMode(val) {
  const rm = String(val || '').trim().toUpperCase();
  if (rm === 'MANUAL') return 'MANUAL';
  return 'AUTO';
}

export class AIProviderHub {
  constructor({ cfg, db, log }) {
    this.cfg = cfg; this.db = db; this.log = log;
    this.vault = new CredentialVault(cfg.dataDir);
    this.pacer = new AIProviderPacer({ minGapMs: cfg?.ai?.minCallGapMs });
    this.rateTracker = new ProviderRateTracker();
    this._autoDiscoverAttemptedAt = new Map();
    this._stickyBySession = new Map();
    this._efficiency = { stickyHits: 0, stickyEvictions: 0, emptyOutputRetries: 0 };
    this.migrateLegacy();
  }

  getStickyForSession(sessionKey = '', now = Date.now()) {
    const key = String(sessionKey || '').trim();
    if (!key || !this._stickyBySession) return null;
    const entry = this._stickyBySession.get(key);
    if (!entry) return null;
    if ((now - Number(entry.at || 0)) > STICKY_SESSION_TTL_MS) {
      this._stickyBySession.delete(key);
      return null;
    }
    return entry;
  }

  noteStickySuccess(sessionKey = '', pick = null, now = Date.now()) {
    const key = String(sessionKey || '').trim();
    const model = String(pick?.model || '').trim();
    const provider = String(pick?.conn?.provider || pick?.provider || '').trim().toLowerCase();
    const connId = String(pick?.conn?.id || pick?.connId || '').trim();
    if (!key || !model || !provider || !this._stickyBySession) return null;
    const prev = this._stickyBySession.get(key);
    const same = prev && prev.provider === provider && prev.model === model && prev.connId === connId;
    const next = {
      provider,
      model,
      connId,
      at: now,
      hits: same ? Number(prev.hits || 0) : 0,
    };
    // Bound memory on small SBC devices (Pi SoloHost)
    if (this._stickyBySession.size > 200 && !this._stickyBySession.has(key)) {
      const oldest = this._stickyBySession.keys().next().value;
      if (oldest) this._stickyBySession.delete(oldest);
    }
    this._stickyBySession.set(key, next);
    return next;
  }

  evictSticky(sessionKey = '', pick = null) {
    const key = String(sessionKey || '').trim();
    if (!key || !this._stickyBySession) return false;
    const entry = this._stickyBySession.get(key);
    if (!entry) return false;
    if (pick) {
      const model = String(pick?.model || '').trim();
      const provider = String(pick?.conn?.provider || pick?.provider || '').trim().toLowerCase();
      if (model && entry.model !== model) return false;
      if (provider && entry.provider !== provider) return false;
    }
    this._stickyBySession.delete(key);
    this._efficiency.stickyEvictions += 1;
    return true;
  }

  stickyInfo() {
    const now = Date.now();
    for (const [k, v] of this._stickyBySession.entries()) {
      if ((now - Number(v?.at || 0)) > STICKY_SESSION_TTL_MS) this._stickyBySession.delete(k);
    }
    return {
      activeSessions: this._stickyBySession.size,
      efficiency: { ...this._efficiency },
    };
  }

  state() {
    const raw = this.db.setting('aiHub', {
      mode: 'SELECTED',
      routingMode: 'AUTO',
      autoTier: 'medium',
      allowPaidFallback: false,
      freeOnly: false,
      providerFreeMode: {},
      strictProvider: true,
      allowCrossProvider: false,
      lockPreferredModel: false,
      allowSensitiveOnTrainingProviders: false,
      preferredProvider: '',
      preferredModel: '',
      preferredModels: [],
      taskRouting: {},
      budget: { dailyCalls: null, dailyTokens: null },
      catalogUpdateEnabled: false,
      connections: [],
    }) || { mode: 'SELECTED', routingMode: 'AUTO', autoTier: 'medium', allowPaidFallback: false, freeOnly: false, providerFreeMode: {}, strictProvider: true, allowCrossProvider: false, lockPreferredModel: false, preferredProvider: '', preferredModel: '', preferredModels: [], connections: [] };
    const normalized = normalizeHubState(raw);
    const cacheDir = this.cfg?.dataDir || '';
    if (cacheDir && Array.isArray(normalized.connections)) {
      let migratedInline = false;
      for (const c of normalized.connections) {
        if (!c || !c.id) continue;
        if (Array.isArray(c.models) && c.models.length > 0) {
          if (setCachedModels(cacheDir, c.id, c.models, { cacheAt: c.cacheAt || null })) {
            migratedInline = true;
          }
        } else {
          const cached = getCachedModels(cacheDir, c.id, { ttlMs: MODEL_CACHE_TTL_MS, allowStale: true });
          if (cached && Array.isArray(cached.models) && cached.models.length > 0) {
            c.models = cached.models;
            if (!c.cacheAt && !c.lastDiscoveryFailedAt && cached.cacheAt) c.cacheAt = cached.cacheAt;
          }
        }
      }
      if (migratedInline) {
        try { this.save(normalized); } catch { /* non-fatal */ }
      }
    }
    return normalized;
  }

  save(next) {
    const cacheDir = this.cfg?.dataDir || '';
    if (cacheDir && next && Array.isArray(next.connections)) {
      const slim = {
        ...next,
        connections: next.connections.map((c) => {
          if (!c || !c.id || !Array.isArray(c.models) || c.models.length === 0) return c;
          const ok = setCachedModels(cacheDir, c.id, c.models, { cacheAt: c.cacheAt || null });
          if (!ok) return c;
          return { ...c, models: [], modelsCount: c.models.length };
        }),
      };
      this.db.setSetting('aiHub', slim);
      return next;
    }
    this.db.setSetting('aiHub', next);
    return next;
  }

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

  lastRouteSelection() { return this._lastRouteSelection || null; }

  publicState() {
    const st = this.state();
    const vaultInfo = this.vault.storageInfo();
    const isManual = st.routingMode === 'MANUAL' || Boolean(st.lockPreferredModel && (st.preferredModel || (st.preferredModels || []).length));
    const allowCrossProvider = Boolean(st.allowCrossProvider);
    return {
      mode: 'SELECTED',
      activeMode: isManual ? 'manual' : 'auto',
      routingMode: st.routingMode || 'AUTO',
      autoTier: normalizeAutoTier(st.autoTier),
      autoTiers: AUTO_TIERS,
      aiUsageLevel: st.aiUsageLevel === 'paid' ? 'paid' : (st.aiUsageLevel === 'free' ? 'free' : (st.freeOnly ? 'free' : (normalizeAutoTier(st.autoTier) === 'max' ? 'paid' : 'free'))),
      allowPaidFallback: !st.freeOnly && Boolean(st.allowPaidFallback),
      freeOnly: Boolean(st.freeOnly),
      providerFreeMode: st.providerFreeMode || {},
      strictProvider: !allowCrossProvider,
      allowCrossProvider,
      lockPreferredModel: Boolean(st.lockPreferredModel),
      allowSensitiveOnTrainingProviders: Boolean(st.allowSensitiveOnTrainingProviders),
      taskRouting: st.taskRouting || {},
      budget: st.budget || { dailyCalls: null, dailyTokens: null },
      catalogUpdateEnabled: Boolean(st.catalogUpdateEnabled),
      preferredProvider: st.preferredProvider || '',
      preferredModel: st.preferredModel || '',
      preferredModels: normalizePreferredModels(st.preferredModels || (st.preferredModel ? [st.preferredModel] : [])),
      lastRoute: this._lastRouteSelection || null,
      efficiency: { ...this._efficiency },
      stickySessions: this._stickyBySession ? this._stickyBySession.size : 0,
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
        const def = getProviderDefinition(c.provider);
        const healthState = mapLegacyConnectionStatus(c);
        const models = normalizeModelsState(c.models);
        const usage = this.rateTracker.getUsageWindow(pacerKeyForConnection(c));
        return {
          id: c.id,
          provider: c.provider,
          name: c.displayName || entry?.name || def?.name || c.provider,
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
          pricingTier: c.pricingTier || entry?.pricingTier || mapPricingTier(entry?.tier, { isLocal: c.provider === 'ollama' || c.provider === 'lmstudio' }),
          tierType: def?.tierType || 'unknown',
          freeTier: def?.freeTier || '',
          rateLimitHint: def?.rateLimitHint || '',
          trainsOnPrompts: Boolean(def?.trainsOnPrompts),
          dataTrainingWarning: def?.dataTrainingWarning || '',
          privacyClass: c.privacyClass || entry?.privacyClass || 'STANDARD',
          allowPrivateLan: Boolean(c.allowPrivateLan),
          isPersonalAiHub: Boolean(c.isPersonalAiHub),
          models: models.map((m) => ({
            id: m.id || m,
            displayName: m.displayName || m.id || m,
            family: m.family || inferFamily(m.id || m),
            verified: m.verified === true,
            available: isModelUsableNow(m),
            deprecated: Boolean(m.deprecated),
            manual: Boolean(m.manual === true || m.source === 'manual'),
            capabilities: m.capabilities || {},
            supportsTools: modelSupportsTools(m, { provider: c.provider }),
            ...(typeof m.isFree === 'boolean' ? { isFree: m.isFree } : {}),
            ...(m.pricing ? { pricing: m.pricing } : {}),
            ...(m.contextWindow ? { contextWindow: Number(m.contextWindow) || null } : {}),
            ...(m.maxOutputTokens ? { maxOutputTokens: Number(m.maxOutputTokens) || null } : {}),
            ...(Number(m.quotaCooldownUntil || 0) > Date.now() ? { quotaCooldownUntil: new Date(Number(m.quotaCooldownUntil)).toISOString() } : {}),
            ...(Number(m.unavailableUntil || 0) > Date.now() ? { unavailableUntil: new Date(Number(m.unavailableUntil)).toISOString() } : {}),
            lastVerified: m.lastVerified || null,
            source: m.source || 'discovery',
          })),
          verifiedCount: models.filter((m) => m.verified === true && !m.deprecated).length,
          deprecatedCount: models.filter((m) => m.deprecated === true).length,
          rateWindow: usage,
          circuitState: Number(c.quotaCooldownUntil || 0) > Date.now() ? 'OPEN' : (Number(c.quotaCooldownUntil || 0) > 0 ? 'HALF_OPEN' : 'CLOSED'),
          quotaCooldownUntil: Number(c.quotaCooldownUntil || 0) > Date.now() ? new Date(Number(c.quotaCooldownUntil)).toISOString() : null,
          freeQuotaCooldownUntil: Number(c.freeQuotaCooldownUntil || 0) > Date.now() ? new Date(Number(c.freeQuotaCooldownUntil)).toISOString() : null,
          lastError: typeof c.lastError === 'string'
            ? (c.lastError || null)
            : (c.lastError && typeof c.lastError === 'object' ? String(c.lastError.reason || c.lastError.code || '').slice(0, 240) || null : null),
          lastErrorCode: typeof c.lastErrorCode === 'string' && c.lastErrorCode ? c.lastErrorCode : null,
          lastVerified: c.lastVerified || null,
          lastDiscoveryAt: c.lastDiscoveryAt || c.cacheAt || null,
          modelSource: c.modelSource || (models.length ? 'cached' : 'none'),
          modelsStale: (() => {
            const last = Date.parse(c.lastDiscoveryAt || c.cacheAt || '') || 0;
            return !last || (Date.now() - last) >= MODEL_REFRESH_TTL_MS;
          })(),
          baseUrl: (c.provider === 'custom' || c.provider === 'ollama' || c.provider === 'lmstudio') ? c.baseUrl : undefined,
          ...(c.accountId ? { accountId: c.accountId } : {}),
        };
      }),
    };
  }

  fullCatalog({ search = '', tier = '', cardFreeOnly = false, privacy = '', filter = '', createOnly = false } = {}) {
    const q = String(search || '').trim().toLowerCase();
    const tierFilter = String(tier || '').trim().toUpperCase();
    const privFilter = String(privacy || '').trim().toUpperCase();
    const modeFilter = String(filter || '').trim().toLowerCase();
    const st = this.state();
    const connByProvider = new Map();
    for (const c of st.connections || []) {
      const pid = String(c.provider || '').toLowerCase();
      if (!connByProvider.has(pid) || this.key(c)) connByProvider.set(pid, c);
    }
    const items = FULL_PROVIDER_CATALOG.filter((p) => {
      if (q && !`${p.id} ${p.name} ${p.freeOffer || ''} ${p.notes || ''} ${p.baseUrl || ''}`.toLowerCase().includes(q)) return false;
      if (tierFilter && String(p.pricingTier || '').toUpperCase() !== tierFilter) return false;
      if (cardFreeOnly && p.signup?.card === true) return false;
      if (privFilter && String(p.privacyClass || '').toUpperCase() !== privFilter) return false;
      if (modeFilter === 'cloud' && (p.billing === 'local' || p.id === 'ollama')) return false;
      if (modeFilter === 'free-tier' && !['free', 'free-quota', 'trial'].includes(p.billing)) return false;
      if (modeFilter === 'paid' && p.billing !== 'paid') return false;
      if (modeFilter === 'local' && p.billing !== 'local' && p.id !== 'ollama') return false;
      if (modeFilter === 'openai-compat' && p.apiCompat !== 'openai-compat') return false;
      if (createOnly && p.supportsToolCalling === 'unsupported') return false;
      return true;
    }).map((p) => {
      const conn = connByProvider.get(String(p.id || '').toLowerCase()) || null;
      const hasKey = conn ? Boolean(this.key(conn)) : false;
      const connectionStatus = !conn || !hasKey
        ? 'not_connected'
        : (conn.status === 'INVALID' || conn.healthState === 'AUTH_ERROR'
          ? 'unavailable'
          : (conn.status === 'VERIFIED' || conn.healthState === 'HEALTHY' ? 'connected' : 'unverified'));
      return {
        ...p,
        connectionStatus,
        hasKey,
        activeModelCount: conn ? normalizeModelsState(conn.models).filter((m) => !m.deprecated).length : 0,
      };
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
    const configuredBaseUrl = conn.baseUrl || conn.config?.baseUrl || '';
    if (conn.provider === 'gemini') return new GeminiProvider({ apiKey, model: firstModel(conn), baseUrl: configuredBaseUrl, db: this.db, log: this.log });
    if (conn.provider === 'deepseek') return new DeepSeekProvider({ apiKey, model: firstModel(conn), baseUrl: configuredBaseUrl });
    if (conn.provider === 'anthropic') return new AnthropicAdapter({ ...conn, baseUrl: configuredBaseUrl, apiKey });
    const resolvedUrl = resolveProviderBaseUrl(conn.provider, {
      ...(conn.config || {}),
      accountId: conn.accountId || conn.config?.accountId,
      baseUrl: configuredBaseUrl || meta?.baseUrl || '',
    });
    const baseUrl = normalizeBaseUrl(resolvedUrl);
    const extraHeaders = {};
    if (conn.config?.organization) extraHeaders['OpenAI-Organization'] = String(conn.config.organization).trim();
    return new OpenAICompatProvider({
      id: conn.provider,
      name: meta?.name || conn.provider,
      apiKey,
      baseUrl,
      model: firstModel(conn) || (conn.provider === 'custom' ? 'auto' : ''),
      headers: extraHeaders,
      allowPrivateLan: Boolean(conn.allowPrivateLan),
      isLocalProvider: conn.provider === 'ollama' || conn.provider === 'lmstudio',
      isPersonalAiHub: isPersonalAiHubEndpoint(baseUrl, { isPersonalAiHub: Boolean(conn.isPersonalAiHub), provider: conn.provider }),
    });
  }

  async testConnection({ provider, apiKey: rawApiKey, baseUrl, accountId = '', config = null, model, allowPrivateLan = false, isPersonalAiHub = false }) {
    const apiKey = sanitizeApiKey(rawApiKey);
    const mismatch = detectProviderKeyMismatch(provider, apiKey);
    if (mismatch) {
      throw Object.assign(new Error(mismatch.message), {
        code: 'PROVIDER_KEY_MISMATCH',
        status: 400,
        classify: {
          code: 'PROVIDER_KEY_MISMATCH',
          subCode: `EXPECTED_${mismatch.expectedProvider.toUpperCase()}`,
          expectedProvider: mismatch.expectedProvider,
          user: mismatch.message,
          retryAfterMs: 0,
        },
      });
    }
    const entry = catalogEntry(provider);
    const resolvedAccountId = String(accountId || config?.accountId || '').trim();
    const rawUrl = baseUrl || config?.baseUrl || entry?.baseUrl || '';
    const effectiveUrl = rawUrl
      ? resolveProviderBaseUrl(provider, { ...(config || {}), ...(resolvedAccountId ? { accountId: resolvedAccountId } : {}), baseUrl: rawUrl })
      : '';
    if (effectiveUrl && entry?.kind !== 'gemini' && entry?.kind !== 'anthropic' && provider !== 'deepseek') {
      const personalHub = isPersonalAiHubEndpoint(effectiveUrl, { isPersonalAiHub: Boolean(isPersonalAiHub), provider });
      const check = validateBaseUrl(effectiveUrl, { allowPrivateLan: Boolean(allowPrivateLan), isLocalProvider: provider === 'ollama' || provider === 'lmstudio' || personalHub });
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
    const fallback = providerFallbackModels(provider, entry).map((mid) => ({ id: mid, displayName: mid, family: inferFamily(mid), available: true, verified: false, capabilities: normalizeCaps({}, mid, provider), source: 'documented-fallback' }));
    const conn = {
      id,
      provider,
      credentialRef: ref,
      baseUrl: effectiveUrl,
      ...(resolvedAccountId ? { accountId: resolvedAccountId } : {}),
      ...(config || resolvedAccountId ? { config: { ...(config || {}), ...(resolvedAccountId ? { accountId: resolvedAccountId } : {}) } } : {}),
      allowPrivateLan: Boolean(allowPrivateLan),
      isPersonalAiHub: Boolean(isPersonalAiHub),
      models: model ? [{ id: model, family: inferFamily(model), verified: false }] : fallback,
    };
    try {
      // Fast-fail OpenRouter Management/Provisioning keys before burning model probes;
      // record non-management 401/403 from /key as fallback rejection if no model verifies,
      // and record openRouterKeyVerified=true when /key returns 200 OK so single-model
      // upstream 401/403 errors never falsely reject a valid OpenRouter key.
      let openRouterKeyAuthErr = null;
      let openRouterKeyVerified = false;
      let openRouterKeyInfo = null;
      if (provider === 'openrouter' && apiKey) {
        try {
          const keyBase = normalizeBaseUrl(effectiveUrl || 'https://openrouter.ai/api/v1');
          const keyRes = await fetch(`${keyBase}/key`, {
            headers: {
              Authorization: `Bearer ${apiKey}`,
              'HTTP-Referer': 'https://github.com/cannoi/app-builder-pi-solohost',
              'X-Title': 'App Builder Pi SoloHost',
            },
            signal: AbortSignal.timeout(8000),
          });
          if (keyRes?.ok) {
            const keyJson = await keyRes.json().catch(() => null);
            const kd = keyJson?.data || {};
            if (kd.is_management_key === true || kd.is_provisioning_key === true) {
              const cls = {
                code: 'PERMISSION_DENIED',
                subCode: 'MANAGEMENT_KEY',
                accountWide: true,
                user: 'This is a Management/Provisioning key and cannot call AI models. Replace it with a regular API key (OpenRouter: https://openrouter.ai/settings/keys — not Management Keys).',
                retryAfterMs: 0,
              };
              throw Object.assign(new Error(`OpenRouter HTTP 403: ${cls.user}`), { status: 403, classify: cls });
            }
            openRouterKeyVerified = true;
            openRouterKeyInfo = {
              isFreeTier: typeof kd.is_free_tier === 'boolean' ? kd.is_free_tier : null,
              limitRemaining: kd.limit_remaining !== null && kd.limit_remaining !== undefined && Number.isFinite(Number(kd.limit_remaining)) ? Number(kd.limit_remaining) : null,
              freeDailyRemaining: kd.free_model_daily_requests?.remaining !== null && kd.free_model_daily_requests?.remaining !== undefined && Number.isFinite(Number(kd.free_model_daily_requests.remaining)) ? Number(kd.free_model_daily_requests.remaining) : null,
              expiresAt: typeof kd.expires_at === 'string' && kd.expires_at ? kd.expires_at : null,
            };
          } else if (keyRes && (keyRes.status === 401 || keyRes.status === 403)) {
            const keyErrText = await keyRes.text().catch(() => '');
            const cls = classifyProviderError(keyErrText, keyRes.status, keyRes.headers);
            if (cls.code === 'INVALID_CREDENTIAL' || (cls.code === 'PERMISSION_DENIED' && cls.accountWide)) {
              openRouterKeyAuthErr = Object.assign(new Error(cls.user), { status: keyRes.status, classify: cls, headers: keyRes.headers });
            }
          }
        } catch (keyErr) {
          if (keyErr?.classify?.subCode === 'MANAGEMENT_KEY') {
            throw keyErr;
          }
        }
      }
      let discovered = [];
      let discoveryErrObj = null;
      try {
        discovered = await this.discover(conn, { force: true, allowFallback: true });
      } catch (err) {
        discoveryErrObj = err;
        const inferredClass = classifyProviderError(err);
        const cls = inferredClass.code === 'QUOTA_EXHAUSTED' ? inferredClass : (err.classify || inferredClass);
        if (cls.subCode === 'MANAGEMENT_KEY' || (!openRouterKeyVerified && (cls.code === 'INVALID_CREDENTIAL' || (cls.code === 'PERMISSION_DENIED' && cls.accountWide)))) throw err;
      }
      if (!Array.isArray(discovered)) discovered = [];
      const discoveryFailedInHub = Boolean(discoveryErrObj || conn._discoveryError);
      if (!discovered.length && model) discovered.push({ id: model, displayName: model, family: inferFamily(model), available: true, verified: false, capabilities: normalizeCaps({}, model, provider), source: 'manual' });
      if (!discovered.length) discovered = fallback;
      if (!discovered.length && (provider === 'custom' || /personal-ai|ollama|lmstudio|localhost|127\.0\.0\.1/i.test(String(effectiveUrl)))) {
        discovered = [{ id: 'auto', displayName: 'auto', family: 'auto', available: true, verified: false, capabilities: normalizeCaps({}, 'auto', provider), source: 'auto-default' }];
      }
      if (!discovered.length) throw Object.assign(new Error('No usable model is known for this provider. Paste the key and try again, or set Base URL for Custom.'), { code: 'MODEL_OR_ENDPOINT_UNAVAILABLE', classify: { code: 'MODEL_OR_ENDPOINT_UNAVAILABLE', user: 'No usable model is known for this provider.' } });
      // Filter out non-chat specialized models before choosing probe candidates (never drop explicit user model).
      const chatDiscovered = discovered.filter((m) => isChatCapableModelId(m?.id || m));
      const probePool = chatDiscovered.length ? chatDiscovered : discovered;
      const preferPaidProbe = Boolean(
        provider === 'openrouter'
        && openRouterKeyInfo
        && openRouterKeyInfo.freeDailyRemaining === 0
        && Number(openRouterKeyInfo.limitRemaining || 0) > 0,
      );
      const orderedProbes = orderProbeModels(probePool, model, { provider, preferPaid: preferPaidProbe });
      let lastProbeErr = null;
      const verifiedSet = new Set();
      let primaryVerified = null;
      // Probe up to 3 candidates when a multi-tier provider rejects a paid model with 402/403.
      const maxProbes = isMultiTierProvider(provider) ? 3 : 2;
      for (const probeId of orderedProbes.slice(0, maxProbes)) {
        const result = await this.probeModel(conn, probeId, { timeoutMs: 15000 });
        if (result.ok) {
          verifiedSet.add(probeId);
          if (!primaryVerified) primaryVerified = probeId;
          if (model && probeId === model) break;
          if (verifiedSet.size >= 2) break;
          continue;
        }
        const cls = result.error?.classify || classifyProviderError(result.error);
        if (cls.subCode === 'MANAGEMENT_KEY' || (!openRouterKeyVerified && (cls.code === 'INVALID_CREDENTIAL' || (cls.code === 'PERMISSION_DENIED' && cls.accountWide)))) throw result.error;
        lastProbeErr = { error: result.error, cls, probeId };
        // On rate limit across whole account (or quota on single-tier provider), stop burning extra probes immediately.
        const probeModelObj = probePool.find((m) => (m?.id || m) === probeId) || { id: probeId };
        const paidProbeOnMultiTier = isMultiTierProvider(provider)
          && !isFreeModel(probeModelObj, provider)
          && probePool.some((m) => isFreeModel(m, provider));
        if (cls.code === 'RATE_LIMITED' || (cls.code === 'QUOTA_EXHAUSTED' && !paidProbeOnMultiTier)) break;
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
        return { ok: true, models, verifiedModel: bestVerified, verifiedModels: [...verifiedSet], healthState: 'HEALTHY', ...(openRouterKeyInfo ? { keyInfo: openRouterKeyInfo } : {}) };
      }
      if (openRouterKeyAuthErr && !openRouterKeyVerified) {
        throw openRouterKeyAuthErr;
      }
      if (discoveryFailedInHub && !openRouterKeyVerified && lastProbeErr && lastProbeErr.cls?.code !== 'TIMEOUT') {
        throw (lastProbeErr.error || discoveryErrObj || Object.assign(new Error(lastProbeErr.cls?.user || 'Connection failed.'), { classify: lastProbeErr.cls }));
      }
      const fallbackCls = lastProbeErr?.cls || { user: 'Connection saved, model verification pending.' };
      const models = probePool.map((m) => ({ ...m, verified: false, lastVerified: null }));
      return { ok: true, models, verifiedModel: null, warning: fallbackCls.user, healthState: 'CONNECTED', ...(openRouterKeyInfo ? { keyInfo: openRouterKeyInfo } : {}) };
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
    let liveOk = false;
    let discoveryErr = null;
    try {
      if (typeof adapter.listModels === 'function' && meta.discover !== false) {
        raw = await adapter.listModels();
        liveOk = Array.isArray(raw) && raw.length > 0;
      } else if (stored?.models?.length) {
        raw = stored.models;
      } else if (conn.models?.length) {
        raw = conn.models;
      }
    } catch (err) {
      const cls = err.classify || classifyProviderError(err);
      if (cls.code === 'INVALID_CREDENTIAL' || cls.code === 'PERMISSION_DENIED') throw Object.assign(err, { classify: cls });
      discoveryErr = cls.user || String(err?.message || err);
      conn._discoveryError = discoveryErr;
      if (!allowFallback) return [];
    }
    // Filter out non-chat models BEFORE capping, dedupe, & preserve free/manual/verified models within the 400-model budget.
    const seenIds = new Set();
    const mappedChat = (raw || [])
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
      .filter(Boolean);
    const filtered = capDiscoveredModels(mappedChat, { provider: conn.provider, existingModels: stored?.models || conn.models || [], limit: 400 });
    let usedFallbackSource = '';
    if (!filtered.length && allowFallback) {
      if (conn.provider === 'gemini') {
        for (const id of GEMINI_MODEL_CANDIDATES) filtered.push({ id, displayName: id });
        usedFallbackSource = 'gemini-fallback';
      } else if (Array.isArray(meta.fallbackModels) && meta.fallbackModels.length) {
        for (const id of meta.fallbackModels) filtered.push({ id, displayName: id });
        usedFallbackSource = 'catalog-fallback';
      } else if (Array.isArray(stored?.models) && stored.models.some((m) => isChatCapableModelId(m?.id || m))) {
        usedFallbackSource = 'cached-models';
      } else {
        const llmSeed = seedModelsForProvider(conn.provider, { llmOnly: true });
        for (const s of llmSeed.slice(0, 20)) {
          const sid = String(s.id || '').trim();
          if (sid && isChatCapableModelId(sid)) {
            filtered.push({ id: sid, displayName: s.name || sid, contextWindow: s.contextWindow || s.context || null, type: s.type || 'chat', source: 'seed-fallback' });
          }
        }
        if (filtered.length) usedFallbackSource = 'seed-fallback';
        if (!filtered.length) {
          const fbs = providerFallbackModels(conn.provider, meta);
          for (const fid of fbs) filtered.push({ id: fid, displayName: fid, source: 'documented-fallback' });
          if (filtered.length) usedFallbackSource = 'documented-fallback';
        }
      }
    }
    const merged = mergeModelsWithSeed(conn.provider, filtered, stored?.models || conn.models || [], { filterNonChat: true });
    const models = merged.models;
    if (stored) {
      const nowIso = new Date().toISOString();
      if (liveOk) {
        stored.models = models;
        stored.cacheAt = nowIso;
        stored.lastDiscoveryAt = nowIso;
        stored.lastDiscoveryError = null;
        stored.modelSource = 'live';
        Object.assign(stored, mergeSeedMetadata(stored, meta));
        this.save(st);
      } else if (discoveryErr) {
        // Do NOT stamp full 24h cacheAt on a failed discovery so the next call retries cleanly.
        stored.lastDiscoveryFailedAt = nowIso;
        stored.lastDiscoveryError = String(discoveryErr).slice(0, 180);
        const existingChat = Array.isArray(stored.models)
          ? stored.models.filter((m) => isChatCapableModelId(m?.id || m))
          : [];
        if (!existingChat.length && models.length) {
          stored.models = models;
          stored.modelSource = usedFallbackSource || 'fallback';
        }
        this.save(st);
        if (!models.length && existingChat.length) return existingChat;
      } else if (merged.deprecatedIds.length || models.length) {
        stored.models = models;
        stored.cacheAt = nowIso;
        stored.lastDiscoveryAt = nowIso;
        stored.modelSource = usedFallbackSource || (filtered.length ? 'live' : 'fallback');
        this.save(st);
      }
    }
    if (!models.length && allowFallback && conn.models?.length) return normalizeModels(conn.models, conn.provider);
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
      const result = await adapter.complete({ prompt: 'Reply with exactly: OK', system: 'Connection verification. Do not perform any other task.', json: false, model: modelId, images: [], maxTokens: 32, timeoutMs });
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
        const isFreeDailyLimit = cls.code === 'QUOTA_EXHAUSTED'
          && cls.subCode === 'FREE_DAILY_LIMIT'
          && isMultiTierProvider(conn.provider)
          && isFreeModel({ id: modelId }, conn.provider);
        if (isFreeDailyLimit) {
          const stFree = this.state();
          const row = stFree.connections.find((c) => c.id === conn.id);
          const cdMs = Math.max(Number(cls.retryAfterMs || 0), 60 * 60 * 1000);
          if (row) {
            row.freeQuotaCooldownUntil = Math.max(Number(row.freeQuotaCooldownUntil || 0), Date.now() + cdMs);
            row.freeQuotaLastError = cls.user;
            if (isLegacyFreeDailyConnectionCooldown(row)) delete row.quotaCooldownUntil;
            row.healthState = (row.models || []).some((m) => m?.verified === true && !m.deprecated) ? 'HEALTHY' : 'CONNECTED';
            this.save(stFree);
          }
          // Try the cheapest non-free non-ultra-premium model on this multi-tier connection before returning.
          const paidCandidates = normalizeModelsState(conn.models)
            .filter((m) => isChatCapableModelId(m?.id) && !m.deprecated && !isFreeModel(m, conn.provider) && !String(m.id).startsWith('~') && !isUltraPremiumModel(m.id));
          paidCandidates.sort((a, b) => {
            const pa = Number(a?.pricing?.prompt);
            const pb = Number(b?.pricing?.prompt);
            const va = Number.isFinite(pa) && pa >= 0 ? pa : 999;
            const vb = Number.isFinite(pb) && pb >= 0 ? pb : 999;
            if (va !== vb) return va - vb;
            return modelTierRank(a?.id || a) - modelTierRank(b?.id || b);
          });
          const paidAlt = paidCandidates[0];
          if (paidAlt && paidAlt.id !== modelId) {
            const altProbe = await this.probeModel(conn, paidAlt.id, { timeoutMs: 12000 });
            if (altProbe.ok) {
              this.markModelVerified(conn.id, paidAlt.id, altProbe.result);
              results.push({ id: conn.id, provider: conn.provider, model: paidAlt.id, healthState: 'HEALTHY', freeQuotaExhausted: true, durationMs: altProbe.result?.durationMs || null });
              continue;
            }
          }
          results.push({ id: conn.id, provider: conn.provider, model: modelId, healthState: row?.healthState || 'CONNECTED', freeQuotaExhausted: true, code: cls.code, message: cls.user });
          continue;
        }
        const isRecoverableModelProbe = !cls.accountWide
          && cls.code !== 'INVALID_CREDENTIAL'
          && cls.subCode !== 'MANAGEMENT_KEY'
          && cls.subCode !== 'BILLING_VERIFICATION_REQUIRED';
        if (isRecoverableModelProbe) {
          const altModels = normalizeModelsState(conn.models)
            .filter((m) => m?.id && m.id !== modelId && isChatCapableModelId(m.id) && !m.deprecated && isModelUsableNow(m))
            .slice(0, 4);
          let recovered = false;
          for (const alt of altModels) {
            const altProbe = await this.probeModel(conn, alt.id, { timeoutMs: 10000 });
            if (altProbe.ok) {
              this.markModelVerified(conn.id, alt.id, altProbe.result);
              results.push({ id: conn.id, provider: conn.provider, model: alt.id, healthState: 'HEALTHY', fallbackFrom: modelId, durationMs: altProbe.result?.durationMs || null });
              recovered = true;
              break;
            }
          }
          if (recovered) continue;
        }
        const hs = mapErrorToHealthState(cls.code);
        this.markError(conn.id, cls.user, (cls.code === 'INVALID_CREDENTIAL' || cls.subCode === 'MANAGEMENT_KEY') ? 'INVALID' : 'ERROR', cls.code);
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
    const existingIdx = st.connections.findIndex((c) => c.id === id || (c.provider === input.provider && c.provider !== 'custom'));
    const prev = existingIdx >= 0 ? st.connections[existingIdx] : null;
    const resolvedAccountId = String(input.accountId || input.config?.accountId || prev?.accountId || prev?.config?.accountId || '').trim();
    const rawUrl = input.baseUrl || prev?.baseUrl || entry?.baseUrl || '';
    const effectiveUrl = rawUrl
      ? resolveProviderBaseUrl(input.provider, { ...(prev?.config || {}), ...(input.config || {}), ...(resolvedAccountId ? { accountId: resolvedAccountId } : {}), baseUrl: rawUrl })
      : '';
    if (effectiveUrl && entry?.kind !== 'gemini' && entry?.kind !== 'anthropic' && input.provider !== 'deepseek') {
      const personalHub = isPersonalAiHubEndpoint(effectiveUrl, { isPersonalAiHub: Boolean(input.isPersonalAiHub), provider: input.provider });
      const check = validateBaseUrl(effectiveUrl, { allowPrivateLan: Boolean(input.allowPrivateLan), isLocalProvider: input.provider === 'ollama' || input.provider === 'lmstudio' || personalHub });
      if (!check.ok) {
        throw Object.assign(new Error(check.message), { code: check.code, requiresLanConfirm: Boolean(check.requiresLanConfirm) });
      }
    }
    const cleanedKey = input.apiKey ? sanitizeApiKey(input.apiKey) : '';
    if (cleanedKey) this.vault.set(ref, cleanedKey);
    const keys = Array.isArray(input.keys)
      ? input.keys
      : (Array.isArray(prev?.keys) ? [...prev.keys] : []);
    if (cleanedKey) {
      const keyMeta = { ref, label: String(input.keyLabel || 'Default').slice(0, 48), addedAt: new Date().toISOString(), lastVerified: input.lastVerified || null, expiresAt: input.expiresAt || null, revoked: false, fail401Count: 0 };
      const kIdx = keys.findIndex((k) => k.ref === ref);
      if (kIdx >= 0) keys[kIdx] = { ...keys[kIdx], ...keyMeta };
      else keys.push(keyMeta);
    }
    const status = input.status || prev?.status || 'UNVERIFIED';
    const nextModels = normalizeModelsState(input.models);
    const healthState = input.healthState || mapLegacyConnectionStatus({ ...prev, status, models: nextModels, lastError: input.lastError || null });
    const mergedConfig = (prev?.config || input.config || resolvedAccountId)
      ? { ...(prev?.config || {}), ...(input.config || {}), ...(resolvedAccountId ? { accountId: resolvedAccountId } : {}) }
      : undefined;
    const next = {
      id,
      provider: input.provider,
      displayName: input.displayName || prev?.displayName || entry?.name || input.provider,
      credentialRef: ref,
      keys,
      baseUrl: effectiveUrl,
      ...(resolvedAccountId ? { accountId: resolvedAccountId } : {}),
      ...(mergedConfig ? { config: mergedConfig } : {}),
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
    if (existingIdx >= 0) {
      const merged = { ...prev, ...next };
      if (cleanedKey && status !== 'INVALID' && !input.lastError) {
        delete merged.quotaCooldownUntil;
        delete merged.freeQuotaCooldownUntil;
        delete merged.freeQuotaLastError;
        delete merged.lastErrorCode;
        this.rateTracker?.clearConnection?.(pacerKeyForConnection(merged));
      }
      st.connections[existingIdx] = merged;
    } else {
      st.connections.push(next);
    }
    this.syncLegacyKeys(st);
    return this.save(st);
  }

  addKeyToConnection(connectionId, { apiKey: rawKey, label = 'Backup key', expiresAt = null, activate = false } = {}) {
    const apiKey = sanitizeApiKey(rawKey);
    if (!apiKey) throw new Error('API key is required.');
    const st = this.state();
    const conn = st.connections.find((c) => c.id === connectionId);
    if (!conn) throw new Error('Connection not found.');
    const mismatch = detectProviderKeyMismatch(conn.provider, apiKey);
    if (mismatch) {
      throw Object.assign(new Error(mismatch.message), {
        code: 'PROVIDER_KEY_MISMATCH',
        classify: {
          code: 'PROVIDER_KEY_MISMATCH',
          expectedProvider: mismatch.expectedProvider,
          user: mismatch.message,
          retryAfterMs: 0,
        },
      });
    }
    const ref = `${conn.id}-key-${Date.now().toString(36)}`;
    this.vault.set(ref, apiKey);
    conn.keys = Array.isArray(conn.keys) ? conn.keys : [];
    conn.keys.push({ ref, label: String(label || 'Backup key').slice(0, 48), addedAt: new Date().toISOString(), lastVerified: null, expiresAt: expiresAt || null, revoked: false, fail401Count: 0 });
    if (activate) {
      conn.credentialRef = ref;
      conn.status = 'READY';
      conn.healthState = 'CONNECTED';
      conn.lastError = null;
      delete conn.lastErrorCode;
      delete conn.quotaCooldownUntil;
      delete conn.freeQuotaCooldownUntil;
      delete conn.freeQuotaLastError;
      this.rateTracker?.clearConnection?.(pacerKeyForConnection(conn));
    }
    this.syncLegacyKeys(st);
    return this.save(st);
  }

  activateKey(connectionId, keyRef) {
    const st = this.state();
    const conn = st.connections.find((c) => c.id === connectionId);
    if (!conn) throw new Error('Connection not found.');
    const hit = (conn.keys || []).find((k) => k.ref === keyRef);
    if (!hit || !this.vault.has(keyRef)) throw new Error('Key not found.');
    hit.revoked = false;
    hit.fail401Count = 0;
    conn.credentialRef = keyRef;
    conn.status = 'READY';
    conn.healthState = 'CONNECTED';
    conn.lastError = null;
    delete conn.lastErrorCode;
    delete conn.quotaCooldownUntil;
    delete conn.freeQuotaCooldownUntil;
    delete conn.freeQuotaLastError;
    this.rateTracker?.clearConnection?.(pacerKeyForConnection(conn));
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

  setRouting({ mode, preferredProvider, preferredModel, preferredModels, routingMode, autoTier, aiUsageLevel, allowPaidFallback, freeOnly, providerFreeMode, setProviderFreeMode, strictProvider, allowCrossProvider, lockPreferredModel, allowSensitiveOnTrainingProviders, taskRouting, budget, catalogUpdateEnabled }) {
    const st = this.state();
    st.mode = 'SELECTED';
    if (preferredProvider != null) st.preferredProvider = String(preferredProvider || '');
    if (preferredModels != null || preferredModel != null) {
      const pair = normalizePreferredModels(preferredModels || (preferredModel ? [preferredModel] : []));
      st.preferredModels = pair.slice(0, 2);
      st.preferredModel = st.preferredModels[0] || '';
    }
    if (mode != null || routingMode != null) {
      const rawMode = mode != null ? String(mode).trim().toUpperCase() : String(routingMode).trim().toUpperCase();
      st.routingMode = normalizeRoutingMode(rawMode);
      if (st.routingMode === 'AUTO' && lockPreferredModel === undefined) {
        st.lockPreferredModel = false;
      }
    }
    if (autoTier != null) {
      st.autoTier = normalizeAutoTier(autoTier);
    }
    if (aiUsageLevel === 'free' || aiUsageLevel === 'paid') {
      st.aiUsageLevel = aiUsageLevel;
      if (aiUsageLevel === 'free') {
        st.freeOnly = true;
        st.allowPaidFallback = false;
        if (autoTier == null) st.autoTier = 'medium';
      } else {
        st.freeOnly = false;
        if (typeof allowPaidFallback !== 'boolean') st.allowPaidFallback = true;
        if (autoTier == null) st.autoTier = 'max';
      }
    }
    if (typeof freeOnly === 'boolean') {
      st.freeOnly = freeOnly;
      st.allowPaidFallback = !freeOnly;
    }
    if (typeof allowPaidFallback === 'boolean') {
      st.allowPaidFallback = allowPaidFallback;
      if (freeOnly === undefined) st.freeOnly = !allowPaidFallback;
    }
    if (providerFreeMode && typeof providerFreeMode === 'object') {
      st.providerFreeMode = normalizeProviderFreeMode(providerFreeMode);
    }
    if (setProviderFreeMode && typeof setProviderFreeMode === 'object' && setProviderFreeMode.provider) {
      const key = String(setProviderFreeMode.provider).trim().toLowerCase();
      st.providerFreeMode = { ...(st.providerFreeMode || {}), [key]: Boolean(setProviderFreeMode.enabled) };
    }
    if (typeof allowCrossProvider === 'boolean') {
      st.allowCrossProvider = allowCrossProvider;
      st.strictProvider = !allowCrossProvider;
    } else if (typeof strictProvider === 'boolean') {
      st.strictProvider = strictProvider;
      st.allowCrossProvider = !strictProvider;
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
    projectId = '',
    sessionKey = '',
  } = {}) {
    const effectivePreferredTier = (preferredTier && preferredTier !== 'auto') ? preferredTier : (preferStrongModel ? 'strong' : 'auto');
    const st = this.state();
    const level = taskComplexity(task);
    const agentStrength = isAgentStrengthTask(task);
    const freeOnly = Boolean(st.freeOnly) || st.aiUsageLevel === 'free';
    const isMaxAuto = normalizeAutoTier(st.autoTier) === 'max' && !Object.values(st.providerFreeMode || {}).some(Boolean);
    const allowPaid = freeOnly
      ? false
      : (allowPaidFallback != null ? Boolean(allowPaidFallback) : (st.aiUsageLevel === 'paid' || st.allowPaidFallback === true || isMaxAuto));
    const skipped = new Set((Array.isArray(cooldownProviders) ? cooldownProviders : []).map((v) => String(v).toLowerCase()));
    const now = Date.now();
    const eligibleBeforeCooldown = (st.connections || []).filter((c) => {
      if (!this.key(c)) return false;
      if (c.status === 'INVALID' || c.healthState === 'AUTH_ERROR') return false;
      if (skipped.has(String(c.provider || '').toLowerCase()) || skipped.has(String(c.id || '').toLowerCase())) return false;
      const entry = catalogEntry(c.provider);
      const priv = c.privacyClass || entry?.privacyClass || 'STANDARD';
      if (!isPrivacyAllowed(priv, { sensitiveData, allowSensitiveOnTrainingProviders: Boolean(st.allowSensitiveOnTrainingProviders) })) return false;
      return true;
    });
    let list = eligibleBeforeCooldown.filter((c) => getEffectiveAccountQuotaCooldownUntil(c) <= now);

    // Respect soft rate-limit tracking only when another connection can take the call.
    if (includeFallbacks && !explicitModel && list.length > 1) {
      const fitting = list.filter((c) => this.rateTracker.canFit(pacerKeyForConnection(c), estimatedTokens, now).ok);
      if (fitting.length) list = fitting;
    }

    const selected = normalizePreferredModels(st.preferredModels || []);
    const prefProv = String(st.preferredProvider || '').toLowerCase();
    const taskOverride = st.taskRouting?.[String(task || '').toUpperCase()] || '';
    const effectiveModelRef = modelRef || (!explicitModel && st.routingMode === 'TASK' && taskOverride ? taskOverride : '');

    const allowCrossProvider = Boolean(st.allowCrossProvider);
    let nonPaidPool = eligibleBeforeCooldown;
    if (prefProv && !explicitModel && !effectiveModelRef && !allowCrossProvider) {
      const allowedProviders = new Set([prefProv]);
      for (const ref of selected) {
        const p = String(ref || '').split(':')[0]?.toLowerCase();
        if (p) allowedProviders.add(p);
      }
      list = list.filter((c) => allowedProviders.has(String(c.provider || '').toLowerCase()) || allowedProviders.has(String(c.id || '').toLowerCase()));
      nonPaidPool = nonPaidPool.filter((c) => allowedProviders.has(String(c.provider || '').toLowerCase()) || allowedProviders.has(String(c.id || '').toLowerCase()));
    }

    const hasNonPaidConn = nonPaidPool.some((c) => {
      const entry = catalogEntry(c.provider);
      const tl = c.pricingTier || entry?.pricingTier || mapPricingTier(entry?.tier, { isLocal: c.provider === 'ollama' });
      return !isPaidTier(tl);
    });

    const hasStateModelLock = Boolean(
      st.lockPreferredModel
      && (String(st.preferredModel || '').trim() || selected.length > 0),
    );
    const lockModel = callerLockModel === false
      ? hasStateModelLock
      : (callerLockModel === true || hasStateModelLock);
    const autoTier = normalizeAutoTier(st.autoTier);
    const wantsStrongPlanning = effectivePreferredTier === 'strong' || preferStrongModel === true || isPlanningTask(task);
    const canEscalate = allowModelEscalation !== false;
    const enforceStrongModel = ((agentStrength || requireTools) && canEscalate || wantsStrongPlanning) && !explicitModel && !lockModel;

    const out = [];
    for (const conn of list) {
      const entry = catalogEntry(conn.provider);
      const tierLabel = conn.pricingTier || entry?.pricingTier || mapPricingTier(entry?.tier, { isLocal: conn.provider === 'ollama' });
      const connIsPaid = isPaidTier(tierLabel);
      const isExplicitlyPreferred = selected.some((s) => s.startsWith(`${conn.provider}:`) || s.startsWith(`${conn.id}:`))
        || prefProv === String(conn.provider || '').toLowerCase()
        || prefProv === String(conn.id || '').toLowerCase()
        || (effectiveModelRef && (effectiveModelRef.startsWith(`${conn.provider}:`) || effectiveModelRef.startsWith(`${conn.id}:`)));
      const connFreeOpt = isProviderFreeOptimized(st, conn.provider);
      const includeTrialHere = Boolean(prefProv && String(conn.provider || '').toLowerCase() === prefProv) || Boolean(st.providerFreeMode?.[String(conn.provider || '').toLowerCase()]);
      // Block paid connections when freeOnly / per-provider free optimization is active.
      if (connIsPaid && connFreeOpt && !explicitModel) continue;
      if (includeFallbacks && connIsPaid && !allowPaid && !explicitModel && !isExplicitlyPreferred && hasNonPaidConn) continue;

      let models = normalizeModelsState(conn.models);
      if (!models.length) {
        const documentedFb = providerFallbackModels(conn.provider, entry);
        const fb = conn.provider === 'gemini' && !documentedFb.length
          ? GEMINI_MODEL_CANDIDATES
          : documentedFb;
        models = fb.map((id) => ({ id, family: inferFamily(id), verified: false }));
      }
      // Method C — strong tasks: if the connection only lists Tier-C models (e.g. gemini-*-flash-lite),
      // expand with provider fallback candidates (Flash/Pro) — never promoting paid models on free-optimized connections.
      if (enforceStrongModel && models.length && models.every((m) => isWeakCodingModel(m.id))) {
        const documentedFb = providerFallbackModels(conn.provider, entry);
        const fb = conn.provider === 'gemini' && !documentedFb.length
          ? GEMINI_MODEL_CANDIDATES
          : documentedFb;
        for (const id of fb) {
          if (!id || isWeakCodingModel(id)) continue;
          if (connFreeOpt && !isFreeModel({ id }, conn.provider, { includeTrial: includeTrialHere })) continue;
          if (!models.some((m) => String(m.id).toLowerCase() === String(id).toLowerCase())) {
            models.push({ id, family: inferFamily(id), verified: false, _promotedFromWeakOnly: true });
          }
        }
      }
      const chatModels = models.filter((m) => isChatCapableModelId(m.id));
      const freeFiltered = (connFreeOpt && !explicitModel)
        ? chatModels.filter((m) => isFreeModel(m, conn.provider, { includeTrial: includeTrialHere }))
        : chatModels;
      if (connFreeOpt && !explicitModel && !freeFiltered.length) continue;
      const basePool = freeFiltered;
      if (!basePool.length) continue;
      const freeCdActive = isMultiTierProvider(conn.provider) && getEffectiveFreeQuotaCooldownUntil(conn) > now;
      if (connFreeOpt && !explicitModel && freeCdActive) continue;
      // Filter out per-model cooldowns (OPEN); models whose 10m/15m cooldown expired re-enter as HALF_OPEN probes.
      const notCooling = basePool.filter((m) => (
        isModelUsableNow(m)
        && !m.deprecated
        && !(Number(m.quotaCooldownUntil || 0) > now)
        && !(freeCdActive && !explicitModel && isFreeModel(m, conn.provider))
      ));
      const pool = notCooling.length ? notCooling : [];
      if (!pool.length) continue;
      const nonWeakQuality = isNonWeakQualityTask(task);
      // Hard-block weak models (flash-lite, nano, mini, 3B-14B, koboldcpp, command-a-reasoning) for coding/tool tasks;
      // soft-filter weak models for QA/Eval tasks whenever stronger candidates exist on the connection.
      let strengthFiltered = enforceStrongModel ? pool.filter((m) => !isWeakCodingModel(m.id)) : pool;
      if (!enforceStrongModel && !explicitModel && !lockModel && nonWeakQuality) {
        const nonWeak = pool.filter((m) => !isWeakCodingModel(m.id));
        if (nonWeak.length) strengthFiltered = nonWeak;
      }
      if (enforceStrongModel && !strengthFiltered.length) continue;
      const toolFiltered = requireTools
        ? strengthFiltered.filter((m) => modelSupportsTools(m, { provider: conn.provider }))
        : strengthFiltered.filter((m) => !isToolCallOnlyModelId(m.id));
      if (requireTools && !toolFiltered.length) continue;
      if (!toolFiltered.length) continue;
      const verified = toolFiltered.filter((m) => m.verified === true);
      // Never allow verified:true on weaker/free models to trap multi-tier providers (OpenRouter/Gemini) or quality/agent tasks away from S/A models.
      const usable = (agentStrength || nonWeakQuality || isMultiTierProvider(conn.provider) || st.aiUsageLevel === 'paid')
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
        const modelIsFree = isFreeModel(model, conn.provider, { includeTrial: includeTrialHere });
        const modelIsPaid = isMultiTierProvider(conn.provider) ? !modelIsFree : connIsPaid;
        out.push({
          conn,
          model: model.id,
          family: model.family || inferFamily(model.id),
          tier: tierCode,
          tierRank,
          pricingTier: tierLabel,
          isPaid: modelIsPaid,
          isFree: typeof model.isFree === 'boolean' ? model.isFree : (isMultiTierProvider(conn.provider) ? modelIsFree : undefined),
          pricing: model.pricing,
          contextWindow: model.contextWindow || model.context_length || null,
          maxOutputTokens: model.maxOutputTokens || model.max_tokens || null,
          type: model.type,
          capabilities: model.capabilities,
          source: model.source,
          local: model.local,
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
        const connFreeOpt = isProviderFreeOptimized(st, conn.provider);
        const includeTrialHere = Boolean(prefProv && String(conn.provider || '').toLowerCase() === prefProv) || Boolean(st.providerFreeMode?.[String(conn.provider || '').toLowerCase()]);
        if (isPaidTier(tierLabel) && (connFreeOpt || (!allowPaid && hasNonPaidConn))) continue;
        const models = normalizeModelsState(conn.models).filter((m) => (
          isChatCapableModelId(m.id)
          && !m.deprecated
          && !(Number(m.quotaCooldownUntil || 0) > now)
          && isModelUsableNow(m)
          && (!connFreeOpt || isFreeModel(m, conn.provider, { includeTrial: includeTrialHere }))
          && (!enforceStrongModel || !isWeakCodingModel(m.id))
          && (requireTools ? modelSupportsTools(m, { provider: conn.provider }) : !isToolCallOnlyModelId(m.id))
        ));
        const documentedFb = providerFallbackModels(conn.provider, entry);
        const fb = conn.provider === 'gemini' && !documentedFb.length
          ? GEMINI_MODEL_CANDIDATES
          : documentedFb;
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
        if (first?.id) {
          const firstIsFree = isFreeModel(first, conn.provider, { includeTrial: includeTrialHere });
          out.push({
            conn,
            model: first.id,
            family: inferFamily(first.id),
            tier: modelTier(first.id),
            tierRank: modelTierRank(first.id),
            pricingTier: tierLabel,
            isPaid: isMultiTierProvider(conn.provider) ? !firstIsFree : isPaidTier(tierLabel),
            isFree: typeof first.isFree === 'boolean' ? first.isFree : (isMultiTierProvider(conn.provider) ? firstIsFree : undefined),
            pricing: first.pricing,
            contextWindow: first.contextWindow || first.context_length || null,
            type: first.type,
            capabilities: first.capabilities,
            source: first.source,
            local: first.local,
            tools: modelSupportsTools(first, { provider: conn.provider }),
            circuitState: 'CLOSED',
            ref: `${conn.provider}:${first.id}`,
            ewma: null,
            budgetNotice: agentStrength ? budgetNoticeForModel(first.id) : null,
            score: 1,
          });
        }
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

    const sorted = finalOut.sort((a, b) => {
      // Always honor explicit user preferredProvider first (even when cross-provider failover is opted in).
      if (prefProv) {
        const pDiff = provBoost(b) - provBoost(a);
        if (pDiff) return pDiff;
      }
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

    // Session-level sticky model: keep reusing the last healthy model for this session/project
    // when it still passes all guards (freeOnly, cooldowns, requireTools, avoidModels, context fit).
    const stickyKey = String(sessionKey || projectId || '').trim();
    if (stickyKey && !explicitModel && !lockModel && !st.lockPreferredModel && sorted.length > 0) {
      const sticky = this.getStickyForSession(stickyKey, now);
      if (sticky) {
        const idx = sorted.findIndex((c) => (
          String(c.conn?.provider || '').toLowerCase() === sticky.provider
          && String(c.model || '') === sticky.model
          && (!sticky.connId || String(c.conn?.id || '') === sticky.connId)
        ));
        if (idx >= 0) {
          const [matched] = sorted.splice(idx, 1);
          matched.selectedReason = 'sticky_session';
          sorted.unshift(matched);
          sticky.hits = Number(sticky.hits || 0) + 1;
          sticky.at = now;
          this._efficiency.stickyHits += 1;
        }
      }
    }
    return sorted;
  }

  /**
   * Stream through the same model candidate policy as execute(). Providers with native streaming
   * stream deltas; complete-only adapters are wrapped in a single-result AsyncIterable.
   */
  async *stream({ task = 'USER_CHAT', prompt = '', system = '', messages = null, modelRef = '', explicitModel = false, projectId = '', sessionKey = '', signal = null, timeoutMs = 60000, tools = null, toolChoice = null, requireTools = false, maxTokens = 0, streamApi = 'chat_completions', avoidModels = [], cooldownProviders = [], budgetGuard = null } = {}) {
    const estimatedTokens = Math.ceil((String(prompt || '').length + String(system || '').length) / 4);
    const stickyKey = String(sessionKey || projectId || '').trim();
    const selection = normalizeModelRef(modelRef);
    const routingRef = selection.mode === 'manual' && selection.provider && selection.model
      ? `${selection.connectionId || selection.provider}:${selection.model}`
      : '';
    const hasDbState = Boolean(this.db && typeof this.db.setting === 'function');
    const stRoute = hasDbState ? this.state() : {};
    const stateLockedRef = (stRoute.lockPreferredModel && stRoute.preferredModel) ? String(stRoute.preferredModel).trim() : '';
    const isLockedStream = Boolean((explicitModel && routingRef) || stateLockedRef);
    const effectiveLockedRef = (explicitModel && routingRef) ? routingRef : stateLockedRef;
    const effectiveExplicit = Boolean(explicitModel || isLockedStream);

    let picks = this.candidates(task, isLockedStream ? effectiveLockedRef : routingRef, {
      explicitModel: effectiveExplicit,
      includeFallbacks: !isLockedStream,
      estimatedTokens,
      requireTools: Boolean(requireTools),
      avoidModels,
      cooldownProviders,
      projectId,
      sessionKey: stickyKey,
    });
    if (isLockedStream && !picks.length && hasDbState) {
      const want = effectiveLockedRef;
      const parts = want.split(':');
      const prov = parts.length > 1 ? parts[0] : (stRoute.preferredProvider || '');
      const mid = parts.length > 1 ? parts.slice(1).join(':') : want;
      const nowMs = Date.now();
      const conn = prov
        ? ((stRoute.connections || []).find((c) => (c.provider === prov || c.id === prov) && this.key(c) && c.status !== 'INVALID')
          || (stRoute.connections || []).find((c) => c.provider === prov || c.id === prov)
          || null)
        : ((stRoute.connections || []).find((c) => this.key(c) && c.status !== 'INVALID' && normalizeModelsState(c.models).some((m) => m.id === mid)) || null);
      if (!conn || !this.key(conn)) {
        throw Object.assign(new Error(`Locked model ${want} stopped (NO_KEY): no active API key is connected. No fallback model was used.`), {
          code: 'AI_LOCKED_MODEL_FAILED', reasonCode: 'NO_KEY', lockedModel: want, lockedModelName: mid, provider: prov || null, noFallback: true,
        });
      }
      if (conn.status === 'INVALID' || conn.healthState === 'AUTH_ERROR') {
        throw Object.assign(new Error(`Locked model ${want} stopped (INVALID_CREDENTIAL). No fallback model was used.`), {
          code: 'AI_LOCKED_MODEL_FAILED', reasonCode: 'INVALID_CREDENTIAL', lockedModel: want, lockedModelName: mid, provider: conn.provider, noFallback: true,
        });
      }
      const existingModel = normalizeModelsState(conn.models).find((m) => m.id === mid);
      const coolUntil = Math.max(isModelBlockedByConnectionQuota(conn, mid, nowMs), Number(existingModel?.quotaCooldownUntil || 0));
      if (coolUntil > nowMs) {
        throw Object.assign(new Error(`Locked model ${want} is paused on cooldown. No fallback model was used.`), {
          code: 'AI_LOCKED_MODEL_EXHAUSTED', reasonCode: 'QUOTA_EXHAUSTED', lockedModel: want, lockedModelName: mid, provider: conn.provider, retryAfterMs: coolUntil - nowMs, noFallback: true,
        });
      }
      picks = [{ conn, model: mid, ref: `${conn.provider}:${mid}`, selectedReason: 'user_locked' }];
    }
    const freeOnly = Boolean(stRoute.freeOnly) || stRoute.aiUsageLevel === 'free';
    const activeAutoTierStream = normalizeAutoTier(stRoute.autoTier);
    const preferPaidStream = stRoute.aiUsageLevel === 'paid' && !freeOnly && !Object.values(stRoute.providerFreeMode || {}).some(Boolean);
    const profile = preferPaidStream
      ? 'strong'
      : (stRoute.routingProfile || stRoute.autoProfile || 'balanced');
    const maxCostPerTurn = stRoute.maxCostPerTurn != null ? Number(stRoute.maxCostPerTurn) : null;
    if (!isLockedStream && !explicitModel) {
      picks = routeCandidates(picks, {
        strategy: freeOnly ? 'free_pool' : (preferPaidStream ? 'auto_paid' : 'auto'),
        freeOnly,
        preferFreeInAuto: !freeOnly && !preferPaidStream && activeAutoTierStream === 'medium',
        providerFreeMode: stRoute.providerFreeMode || {},
        preferredProvider: stRoute.preferredProvider || '',
        allowCrossProvider: Boolean(stRoute.allowCrossProvider),
        autoTier: activeAutoTierStream,
        task,
        prompt,
        profile,
        requireTools: Boolean(requireTools),
        maxCostPerTurn,
        explicitModel: false,
        estimatedInputTokens: estimatedTokens,
        sensitiveData: Boolean(stRoute.sensitiveData),
        rateTracker: this.rateTracker,
      });
      if (stickyKey && picks.length > 1) {
        const sticky = this.getStickyForSession(stickyKey);
        if (sticky) {
          const sIdx = picks.findIndex((c) => (
            String(c.conn?.provider || '').toLowerCase() === sticky.provider
            && String(c.model || '') === sticky.model
            && (!sticky.connId || String(c.conn?.id || '') === sticky.connId)
          ));
          if (sIdx >= 0) {
            const [matched] = picks.splice(sIdx, 1);
            matched.selectedReason = 'sticky_session';
            picks.unshift(matched);
          }
        }
      }
    }
    if (!picks.length) throw Object.assign(new Error('No eligible streaming provider is connected.'), { code: 'AI_UNAVAILABLE' });
    const candidates = isLockedStream ? picks.slice(0, 1) : picks.slice(0, 8);
    const setLastSelection = (pick) => {
      if (!pick) return;
      const def = getProviderDefinition(pick.conn?.provider);
      if (pick.selectedReason || isLockedStream) {
        this._lastRouteSelection = {
          model: pick.model,
          provider: pick.conn?.provider,
          tier: pick.tier || pick.meta?.tier,
          tierType: pick.tierType || def?.tierType || 'unknown',
          freeTier: pick.freeTier || def?.freeTier || '',
          rateLimitHint: pick.rateLimitHint || def?.rateLimitHint || '',
          trainsOnPrompts: Boolean(pick.trainsOnPrompts ?? def?.trainsOnPrompts),
          dataTrainingWarning: pick.dataTrainingWarning || def?.dataTrainingWarning || '',
          source: pick.source || pick.meta?.source,
          pool: pick.pool,
          selectedReason: pick.selectedReason || (isLockedStream ? 'user_locked' : 'auto'),
          at: Date.now(),
        };
      }
    };
    setLastSelection(candidates[0]);
    const onCandidateFailed = (pick, error) => {
      const cd = classifyCooldown(error) || { kind: 'other', code: 'transient_other', ms: 120_000, markProvider: false, reason: 'other' };
      const connKey = String(pick.conn?.id || pick.conn?.provider || 'ai');
      const modelKey = `${connKey}:${pick.model}`;
      if (stickyKey) this.evictSticky(stickyKey, pick);
      try {
        if (cd.rateLimits) {
          this.rateTracker?.recordCall?.(connKey, modelKey, { ok: false, durationMs: 0, tokens: 0, rateLimits: cd.rateLimits });
        }
        this.rateTracker?.setCooldown?.(modelKey, {
          retryAfterMs: cd.ms,
          reason: cd.code || cd.reason,
          source: cd.cooldownSource || 'route-failover',
        });
        const multiTierWithFree = isMultiTierProvider(pick.conn?.provider)
          && connectionHasUsableFreeModels(pick.conn)
          && !isFreeModel({ id: pick.model }, pick.conn?.provider);
        const errStatusNum = Number(error?.status || error?.statusCode || 0);
        const errMsgLower = String(error?.message || '').toLowerCase();
        const isMgmtErr = error?.classify?.subCode === 'MANAGEMENT_KEY'
          || /is_management_key|management[_\s-]*key|provisioning[_\s-]*key|cannot[_\s-]*call[_\s-]*ai[_\s-]*models|not[_\s-]*allowed[_\s-]*for[_\s-]*provisioning/i.test(errMsgLower);
        const isAccountWide403 = Boolean(error?.classify?.accountWide)
          || isMgmtErr
          || /verified payment card/i.test(errMsgLower);
        const isModelOnly403 = errStatusNum === 403
          && !isAccountWide403
          && !/invalid api key|unauthorized/i.test(errMsgLower)
          && canOtherModelsWorkOnConn(pick.conn, pick.model);
        // P0: account-wide payment-card / management-key AUTH must sticky-skip the whole provider
        if (isAccountWide403 && pick.conn) {
          const coolMs = Math.max(cd.ms || 0, 60 * 60 * 1000);
          const coolUntil = Date.now() + coolMs;
          const errStr = redactProviderSecrets(
            error?.classify?.user
              || (isMgmtErr
                ? 'This is a Management/Provisioning key and cannot call AI models. Replace it with a regular API key (OpenRouter: https://openrouter.ai/settings/keys — not Management Keys).'
                : 'Account authentication or billing verification required.'),
          ).slice(0, 240);
          const errCodeStr = isMgmtErr ? 'MANAGEMENT_KEY' : (error?.classify?.code || 'PERMISSION_DENIED');
          pick.conn.healthState = 'AUTH_ERROR';
          pick.conn.status = 'INVALID';
          pick.conn.quotaCooldownUntil = coolUntil;
          pick.conn.lastError = errStr;
          pick.conn.lastErrorCode = errCodeStr;
          try {
            const stPersist = this.state();
            const storedRow = (stPersist.connections || []).find((c) => c.id === pick.conn.id);
            if (storedRow) {
              storedRow.healthState = 'AUTH_ERROR';
              storedRow.status = 'INVALID';
              storedRow.quotaCooldownUntil = coolUntil;
              storedRow.lastError = errStr;
              storedRow.lastErrorCode = errCodeStr;
              this.save(stPersist);
            }
          } catch { /* ignore persistence errors */ }
          this.rateTracker?.setCooldown?.(connKey, {
            retryAfterMs: coolMs,
            reason: errCodeStr,
            source: 'account-auth',
          });
        } else if (cd.markProvider && pick.conn && !isModelOnly403 && !(cd.kind === 'billing' && multiTierWithFree)) {
          const coolUntil = Date.now() + cd.ms;
          const errStr = redactProviderSecrets(String(error?.classify?.user || cd.reason || cd.code || 'auth_or_billing_error')).slice(0, 240);
          const errCodeStr = String(cd.code || 'auth_or_billing_error');
          pick.conn.healthState = cd.kind === 'auth' ? 'AUTH_ERROR' : 'QUOTA_EXCEEDED';
          pick.conn.quotaCooldownUntil = coolUntil;
          pick.conn.lastError = errStr;
          pick.conn.lastErrorCode = errCodeStr;
          try {
            const stPersist = this.state();
            const storedRow = (stPersist.connections || []).find((c) => c.id === pick.conn.id);
            if (storedRow) {
              storedRow.healthState = pick.conn.healthState;
              storedRow.quotaCooldownUntil = coolUntil;
              storedRow.lastError = errStr;
              storedRow.lastErrorCode = errCodeStr;
              this.save(stPersist);
            }
          } catch { /* ignore persistence errors */ }
          this.rateTracker?.setCooldown?.(connKey, {
            retryAfterMs: cd.ms,
            reason: errCodeStr,
            source: 'auth-or-billing',
          });
        }
      } catch { /* ignore tracker errors */ }
      this.log?.warn?.('[hub.stream] pre-first-byte failover', {
        model: pick.model,
        provider: pick.conn?.provider,
        status: error?.status || error?.statusCode,
        code: cd.code || error?.code,
        cooldown: cd.kind,
        detail: redactProviderSecrets(String(error?.message || '')).slice(0, 160),
      });
    };
    const self = this;
    yield* streamWithFirstByteFailover(candidates, async (pick, outerSignal) => {
      const paceKey = pacerKeyForConnection(pick.conn);
      const modelKey = `${paceKey}:${pick.model}`;
      const attemptStarted = Date.now();
      await self.pacer?.waitTurn?.({ key: paceKey, signal: outerSignal });
      const adapter = self.adapter({ ...pick.conn, models: [{ id: pick.model }] });
      const modelMeta = normalizeModelsState(pick.conn.models).find((m) => m.id === pick.model);
      const maxContextTokens = Number(modelMeta?.contextWindow || modelMeta?.context_length || 32768);
      const normalizedMessages = Array.isArray(messages) && messages.length
        ? normalizeMessages(messages, { system, maxContextTokens, reserveTokens: maxTokens || 2048 })
        : null;
      const fallbackPrompt = normalizedMessages
        ? normalizedMessages.filter((m) => m.role !== 'system').map((m) => `${String(m.role || 'user').toUpperCase()}: ${typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '')}`).join('\n\n')
        : prompt;
      const request = {
        prompt: fallbackPrompt, system, messages: normalizedMessages || messages, input: normalizedMessages ? normalizedMessages.filter((m) => m.role !== 'system') : fallbackPrompt, model: pick.model, tools, toolChoice,
        signal: outerSignal, timeoutMs, maxTokens, maxContextTokens,
      };
      const reservation = budgetGuard?.reserve
        ? await budgetGuard.reserve({
            prompt: fallbackPrompt,
            system,
            messages: normalizedMessages || messages,
            images: [],
            tools,
            hasTools: Boolean(requireTools || tools?.length),
            maxTokens: maxTokens || (tools?.length ? 8192 : 4096),
          })
        : null;
      const boundedRequest = reservation
        ? { ...request, maxTokens: reservation.maxOutputTokens }
        : request;
      const settle = async (result) => {
        if (!reservation) return;
        await budgetGuard.settle(reservation, result);
      };
      const fail = async (error) => {
        if (!reservation) return;
        await budgetGuard.fail(reservation, error);
      };
      const streamMethod = streamApi === 'responses' && typeof adapter.streamResponses === 'function'
        ? adapter.streamResponses.bind(adapter)
        : (typeof adapter.stream === 'function' ? adapter.stream.bind(adapter) : null);
      if (streamMethod) {
        let source;
        try {
          source = streamMethod(boundedRequest);
        } catch (error) {
          await fail(error);
          throw error;
        }
        return (async function* () {
          let sawFirst = false;
          let tokens = estimatedTokens;
          let usage = null;
          let finished = false;
          let settled = false;
          try {
            for await (const chunk of source) {
              if (!sawFirst) {
                sawFirst = true;
                setLastSelection(pick);
                if (stickyKey) self.noteStickySuccess(stickyKey, pick);
              }
              const chunkUsage = chunk?.usage || chunk?.data?.usage;
              if (chunkUsage) usage = chunkUsage;
              const chunkTokens = Number(chunkUsage?.total_tokens || chunkUsage?.totalTokens || chunk?.tokens || 0);
              if (chunkTokens > 0) tokens = chunkTokens;
              yield { ...chunk, modelRef: { provider: pick.conn.provider, model: pick.model, connectionId: pick.conn.id } };
            }
            finished = true;
            await settle({ usage, tokens: usage ? undefined : null });
            settled = true;
          } catch (error) {
            await fail(error);
            settled = true;
            throw error;
          } finally {
            if (!finished && !settled) {
              await fail(Object.assign(new Error('AI stream ended before completion.'), { code: 'AI_STREAM_INCOMPLETE' }));
            }
          }
          if (sawFirst) {
            self.pacer?.noteSuccess?.(paceKey);
            self.rateTracker?.recordCall?.(paceKey, modelKey, { ok: true, durationMs: Math.max(1, Date.now() - attemptStarted), tokens });
            if (hasDbState) self.markModelVerified?.(pick.conn.id, pick.model, { tokens, durationMs: Math.max(1, Date.now() - attemptStarted) });
          }
        })();
      }
      let result;
      try {
        result = await adapter.complete(boundedRequest);
      } catch (error) {
        await fail(error);
        throw error;
      }
      await settle(result);
      setLastSelection(pick);
      if (stickyKey) self.noteStickySuccess(stickyKey, pick);
      const durationMs = result?.durationMs || Math.max(1, Date.now() - attemptStarted);
      self.pacer?.noteSuccess?.(paceKey);
      self.rateTracker?.recordCall?.(paceKey, modelKey, { ok: true, durationMs, tokens: result?.tokens || estimatedTokens, rateLimits: result?.rateLimits || null });
      if (hasDbState) self.markModelVerified?.(pick.conn.id, pick.model, result);
      const provider = result?.provider || pick.conn.provider;
      const model = result?.model || pick.model;
      return (async function* () {
        const modelRef = { provider, model, connectionId: pick.conn.id };
        if (result?.reasoning) yield createStreamChunk('reasoning', { delta: String(result.reasoning), provider, model, modelRef });
        if (result?.text) yield createStreamChunk('text', { delta: String(result.text), provider, model, modelRef });
        for (const call of result?.toolCalls || []) yield createStreamChunk('tool_call', { toolCall: call, provider, model, modelRef });
        if (result?.usage || result?.tokens) yield createStreamChunk('usage', { usage: result.usage || { total_tokens: result.tokens }, provider, model, modelRef });
        yield createStreamChunk('done', { provider, model, modelRef, finishReason: result?.finishReason || 'stop' });
      })();
    }, { signal, onCandidateFailed });
  }

  async execute({
    task,
    prompt,
    system,
    messages = null,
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
    projectId = '',
    sessionKey = '',
    maxContextTokens = 0,
    budgetGuard = null,
  }) {
    const stickyKey = String(sessionKey || projectId || '').trim();
    const effectivePreferredTier = (preferredTier && preferredTier !== 'auto') ? preferredTier : (preferStrongModel ? 'strong' : 'auto');
    const st = this.state();
    const level = taskComplexity(task);
    const messagesBlob = Array.isArray(messages) && messages.length ? JSON.stringify(messages) : '';
    const estimatedTokens = estimateTokensFromText(`${system || ''}\n${prompt || ''}\n${messagesBlob}`);
    const freeOnlyMode = Boolean(st.freeOnly) || st.aiUsageLevel === 'free';
    const isMaxAutoExec = normalizeAutoTier(st.autoTier) === 'max' && !Object.values(st.providerFreeMode || {}).some(Boolean);
    const allowPaid = freeOnlyMode
      ? false
      : (allowPaidFallback != null ? Boolean(allowPaidFallback) : (st.aiUsageLevel === 'paid' || st.allowPaidFallback === true || isMaxAutoExec));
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

    if (!isLockedSelection) {
      const nowMs = Date.now();
      const prefProvScope = String(st.preferredProvider || '').trim().toLowerCase();
      const discoverable = (st.connections || []).filter((c) => {
        if (!this.key(c) || c.status === 'INVALID' || c.healthState === 'AUTH_ERROR') return false;
        if (prefProvScope && !st.allowCrossProvider && String(c.provider || '').toLowerCase() !== prefProvScope && String(c.id || '').toLowerCase() !== prefProvScope) return false;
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
    }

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
        projectId,
        sessionKey: stickyKey,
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
      const connCoolingUntil = isModelBlockedByConnectionQuota(conn, mid, nowMs);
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
        budgetNotice: isAgentStrengthTask(task) ? budgetNoticeForModel(mid) : null,
        score: 100,
      }];
    } else {
      const ladderMax = Number(process.env.AI_LADDER_MAX || 4);
      const agentStrength = isAgentStrengthTask(task);
      const freeOnlyMode = Boolean(st.freeOnly) || st.aiUsageLevel === 'free';
      const activeAutoTier = normalizeAutoTier(st.autoTier);
      const hasMultiTierPick = picks.some((p) => isMultiTierProvider(p.conn?.provider));
      const allMultiTier = picks.length > 0 && picks.every((p) => isMultiTierProvider(p.conn?.provider));
      const prefIsMultiTier = isMultiTierProvider(st.preferredProvider || '');
      const hasProviderFreeMode = Object.values(st.providerFreeMode || {}).some(Boolean);
      const preferPaidExecution = allowPaid && st.aiUsageLevel === 'paid' && !freeOnlyMode && !hasProviderFreeMode;
      const shouldRouteFreeFirst = freeOnlyMode
        || hasProviderFreeMode
        || (hasMultiTierPick && !allowPaid)
        || ((allMultiTier || prefIsMultiTier) && !preferPaidExecution && activeAutoTier === 'medium');
      if (!explicitModel && st.routingMode !== 'MANUAL' && picks.length > 1 && (shouldRouteFreeFirst || preferPaidExecution || activeAutoTier === 'max')) {
        const routedPicks = routeCandidates(picks, {
          strategy: freeOnlyMode ? 'free_pool' : (preferPaidExecution ? 'auto_paid' : 'auto'),
          freeOnly: freeOnlyMode,
          preferFreeInAuto: Boolean(shouldRouteFreeFirst && !preferPaidExecution),
          providerFreeMode: st.providerFreeMode || {},
          preferredProvider: st.preferredProvider || '',
          allowCrossProvider: Boolean(st.allowCrossProvider),
          autoTier: activeAutoTier,
          task,
          prompt,
          profile: preferPaidExecution ? 'strong' : (st.routingProfile || 'balanced'),
          requireVision,
          requireTools,
          estimatedInputTokens: estimatedTokens,
          sensitiveData,
          rateTracker: this.rateTracker,
        });
        if (routedPicks.length) picks = routedPicks;
        if (stickyKey && !isLockedSelection && !st.lockPreferredModel && picks.length > 1) {
          const sticky = this.getStickyForSession(stickyKey);
          if (sticky) {
            const sIdx = picks.findIndex((c) => (
              String(c.conn?.provider || '').toLowerCase() === sticky.provider
              && String(c.model || '') === sticky.model
              && (!sticky.connId || String(c.conn?.id || '') === sticky.connId)
            ));
            if (sIdx >= 0) {
              const [matched] = picks.splice(sIdx, 1);
              matched.selectedReason = 'sticky_session';
              picks.unshift(matched);
            }
          }
        }
      }
      const distinctConnCount = new Set(picks.map((p) => p.conn?.id || p.conn?.provider)).size;
      const effectiveLadderMax = process.env.AI_LADDER_MAX
        ? Math.max(1, ladderMax)
        : Math.min(Math.max(ladderMax, distinctConnCount), 10);
      const ladder = picks.length > 1
        ? (agentStrength ? diversifyLadderByConnection(picks, effectiveLadderMax) : sameFamilyFirstLadder(picks, effectiveLadderMax))
        : picks;
      const strongestRef = ladder[0]?.model || picks[0]?.model || '';
      const lockModel = Boolean(st.lockPreferredModel && (String(st.preferredModel || '').trim() || preferred.length > 0));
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
      const prefProvScope = String(st.preferredProvider || '').trim().toLowerCase();
      const discoverable = (st.connections || []).filter((c) => {
        if (!this.key(c) || c.status === 'INVALID' || c.healthState === 'AUTH_ERROR') return false;
        if (prefProvScope && !st.allowCrossProvider && String(c.provider || '').toLowerCase() !== prefProvScope && String(c.id || '').toLowerCase() !== prefProvScope) return false;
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
      const keyed = (st.connections || []).filter((c) => this.key(c));
      const configured = keyed.filter((c) => c.status !== 'INVALID' && c.healthState !== 'AUTH_ERROR');
      if (keyed.length > 0 && configured.length === 0) {
        throw Object.assign(new Error('All connected AI API keys have authentication errors. Please check or replace your API key in Settings.'), { code: 'AI_AUTH' });
      }
      const quotaCooling = configured.filter((c) => {
        if (getEffectiveAccountQuotaCooldownUntil(c) > nowMs) return true;
        return isProviderFreeOptimized(st, c.provider) && getEffectiveFreeQuotaCooldownUntil(c) > nowMs;
      });
      const agentStrengthTask = isAgentStrengthTask(task);
      const hasStateModelLock = Boolean(st.lockPreferredModel && (String(st.preferredModel || '').trim() || preferred.length > 0));
      const enforceStrongHere = (agentStrengthTask || requireTools) && !isLockedSelection && !hasStateModelLock;
      const hasNonPaidConfigured = configured.some((c) => {
        const cEntry = catalogEntry(c.provider);
        const cTier = c.pricingTier || cEntry?.pricingTier || mapPricingTier(cEntry?.tier, { isLocal: c.provider === 'ollama' });
        return !isPaidTier(cTier);
      });
      const nonCoolingWithEligible = configured.filter((c) => {
        if (getEffectiveAccountQuotaCooldownUntil(c) > nowMs) return false;
        const cEntry = catalogEntry(c.provider);
        const cTier = c.pricingTier || cEntry?.pricingTier || mapPricingTier(cEntry?.tier, { isLocal: c.provider === 'ollama' });
        const cIsPaid = isPaidTier(cTier);
        if (cIsPaid && (freeOnlyMode || (!allowPaid && hasNonPaidConfigured && !isLockedSelection))) return false;
        const freeBlocked = isProviderFreeOptimized(st, c.provider) && getEffectiveFreeQuotaCooldownUntil(c) > nowMs;
        if (freeBlocked) return false;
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
        const providerFailures = quotaCooling.map((c) => {
          const until = getEffectiveAccountQuotaCooldownUntil(c) > nowMs
            ? getEffectiveAccountQuotaCooldownUntil(c)
            : getEffectiveFreeQuotaCooldownUntil(c);
          const isFreeOnlyCap = !(getEffectiveAccountQuotaCooldownUntil(c) > nowMs) && getEffectiveFreeQuotaCooldownUntil(c) > nowMs;
          return {
            provider: c.provider,
            connectionId: c.id,
            model: null,
            code: isFreeOnlyCap ? 'FREE_DAILY_LIMIT' : 'QUOTA_COOLDOWN',
            retryAt: new Date(until).toISOString(),
            message: isFreeOnlyCap
              ? 'Daily free-model quota reached; switch to paid/balanced mode or wait for daily reset.'
              : 'Provider quota cooldown is still active.',
          };
        });
        const soonestUntil = Math.min(...providerFailures.map((x) => Date.parse(x.retryAt)).filter((n) => n > nowMs));
        const retryAfterMs = Number.isFinite(soonestUntil) && soonestUntil > nowMs ? (soonestUntil - nowMs) : 0;
        const resetAt = retryAfterMs > 0 ? new Date(soonestUntil).toISOString() : undefined;
        const freeOnlyExhausted = providerFailures.every((x) => x.code === 'FREE_DAILY_LIMIT');
        const msg = freeOnlyExhausted
          ? 'Daily free-model quota is exhausted on this provider. Wait for the daily reset, use 0-AI templates, or switch to a paid model if your key has credits.'
          : 'All configured AI providers are paused because their quota or balance is exhausted. Add credits or wait for quota recovery, then resume the task.';
        throw Object.assign(new Error(msg), { code: 'AI_QUOTA', ...(freeOnlyExhausted ? { subCode: 'FREE_DAILY_LIMIT' } : {}), providerFailures, providerErrors: providerFailures.map((x) => `${x.provider}: ${x.code.toLowerCase()}`), ...(retryAfterMs > 0 ? { retryAfterMs, resetAt } : {}) });
      }
      if (sensitiveData && configured.length) {
        throw Object.assign(new Error('No eligible privacy-safe AI provider is available for sensitive data. Connect a local or standard-privacy provider, or confirm override in Settings.'), { code: 'AI_PRIVACY_BLOCKED' });
      }
      // A6: soft handling — allow opt-in (allowWeakModel) to build a simple app instead of permanent block
      if ((agentStrengthTask || requireTools) && configured.length && nonCoolingWithEligible.length === 0) {
        const skipSet = new Set((Array.isArray(cooldownProviders) ? cooldownProviders : []).map((v) => String(v || '').toLowerCase()));
        const prefProvScope = String(st.preferredProvider || '').trim().toLowerCase();
        const nonSkippedConfigured = configured.filter((c) => {
          if (skipSet.has(String(c.provider || '').toLowerCase()) || skipSet.has(String(c.id || '').toLowerCase())) return false;
          if (prefProvScope && !st.allowCrossProvider && String(c.provider || '').toLowerCase() !== prefProvScope && String(c.id || '').toLowerCase() !== prefProvScope) return false;
          return true;
        });
        const weakEntries = nonSkippedConfigured.flatMap((c) => (
          normalizeModelsState(c.models)
            .filter((m) => isChatCapableModelId(m.id) && !m.deprecated && isModelUsableNow(m) && !(Number(m.quotaCooldownUntil || 0) > nowMs) && isWeakCodingModel(m.id) && (!isProviderFreeOptimized(st, c.provider) || isFreeModel(m, c.provider, { includeTrial: Boolean(prefProvScope && String(c.provider || '').toLowerCase() === prefProvScope) })) && (!requireTools ? !isToolCallOnlyModelId(m.id) : modelSupportsTools(m, { provider: c.provider })))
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
      if (Array.isArray(cooldownProviders) && cooldownProviders.length > 0 && configured.length > 0) {
        const cdSkip = new Set(cooldownProviders.map((v) => String(v || '').toLowerCase()));
        const allHiddenByCooldown = configured.every((c) => cdSkip.has(String(c.provider || '').toLowerCase()) || cdSkip.has(String(c.id || '').toLowerCase()));
        if (allHiddenByCooldown) {
          throw Object.assign(new Error('All configured AI providers are temporarily cooling down after rate limits or timeouts. Wait briefly and retry.'), { code: 'AI_RATE_LIMIT', retryAfterMs: 30_000 });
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
    const reserveOutputDefault = defaultMaxTokens || ((forceRequireTools || json || (Array.isArray(tools) && tools.length)) ? 8192 : 4096);
    const callProvider = async (adapter, request) => {
      const reservation = budgetGuard?.reserve
        ? await budgetGuard.reserve({
            prompt,
            system,
            messages,
            images: request.images,
            tools: request.tools,
            hasTools: Boolean(request.requireTools || request.tools?.length),
            json: request.json,
            maxTokens: request.maxTokens || reserveOutputDefault,
          })
        : null;
      const boundedRequest = reservation
        ? { ...request, maxTokens: reservation.maxOutputTokens }
        : request;
      let result;
      try {
        result = await adapter.complete(boundedRequest);
      } catch (error) {
        if (reservation) await budgetGuard.fail(reservation, error);
        throw error;
      }
      if (reservation) await budgetGuard.settle(reservation, result);
      if (signal?.aborted || cancelSignal?.aborted) {
        throw Object.assign(new Error('AI request completed after cancellation.'), { code: 'AI_CANCELLED', name: 'AbortError' });
      }
      return result;
    };
    const externalSignals = [signal, cancelSignal].filter((candidate) => candidate && typeof candidate.addEventListener === 'function');
    const externalSignal = externalSignals.length > 1 ? AbortSignal.any(externalSignals) : externalSignals[0] || null;
    const hasFallbacks = picks.length > 1 && !isLockedSelection;
    // Restored generous timeouts per user instruction; bounded to prevent any request from hanging infinitely.
    const perAttemptCap = isInteractive
      ? (timeoutMs > 0 ? Math.min(timeoutMs, 45_000) : 30_000)
      : isPlanningFast
        ? (timeoutMs > 0 ? Math.min(timeoutMs, 90_000) : 90_000)
        : isCodeOrAgent
          ? (timeoutMs > 0 ? Math.min(timeoutMs, 150_000) : (isLockedSelection ? 120_000 : 90_000))
          : (timeoutMs > 0 ? Math.min(timeoutMs, 90_000) : 60_000);
    const totalBudget = isInteractive
      ? 55_000
      : isPlanningFast
        ? (timeoutMs > 0 ? Math.max(perAttemptCap, Math.round(timeoutMs * 1.5)) : 120_000)
        : isCodeOrAgent
          ? (timeoutMs > 0 ? Math.max(perAttemptCap, Math.round(timeoutMs * 1.5)) : 150_000)
          : (timeoutMs > 0 ? Math.round(timeoutMs * 1.5) : 120_000);
    const badConnections = new Set();
    const failedModelStems = new Set();
    const queuedKeys = new Set(picks.map((p) => `${p.conn.id}:${p.model}`));
    const attemptedLowerTierByConn = new Map(); // connId -> Set<modelId> tried via quota lower-tier fallback
    const quotaFallbackQueuedByConn = new Map(); // connId -> count of random lower-tier probes already scheduled

    for (let idx = 0; idx < picks.length; idx += 1) {
      const pick = picks[idx];
      if (cancelSignal?.aborted) break;
      if (badConnections.has(pick.conn.id)) continue;
      const pickStem = `${pick.conn.id}:${baseModelStem(pick.model)}`;
      if (failedModelStems.has(pickStem) && !isLockedSelection) continue;
      let attemptSignal = signal;
      let attemptTimeoutMs = perAttemptCap || timeoutMs;
      const modelIdLower = String(pick.model || '').toLowerCase();
      const isBlindFreeRouter = (modelIdLower === 'openrouter/free' || modelIdLower.endsWith(':free')) && hasFallbacks;
      const isUnverifiedPlanningProbe = Boolean(isPlanningFast && !isLockedSelection && !pick.verified && !pick.explicit && (picks.length - idx) > 2);
      const effectiveCapMs = isBlindFreeRouter && perAttemptCap > 22_000
        ? 22_000
        : (isUnverifiedPlanningProbe && perAttemptCap > 12_000 ? 12_000 : perAttemptCap);
      const boundedCap = Math.max(4000, Math.min(effectiveCapMs > 0 ? effectiveCapMs : (isCodeOrAgent ? 90_000 : 30_000), 150_000));
      const remaining = totalBudget > 0 ? totalBudget - (Date.now() - startedAt) : boundedCap;
      if (tries >= 1 && remaining < 4000) break;
      const ms = Math.max(4000, Math.min(boundedCap, remaining > 0 ? remaining : boundedCap));
      const own = AbortSignal.timeout(ms);
      attemptSignal = externalSignal ? AbortSignal.any([own, externalSignal]) : own;
      attemptTimeoutMs = ms;
      tries += 1;
      const attemptStarted = Date.now();
      const paceKey = pacerKeyForConnection(pick.conn);
      const modelKey = `${paceKey}:${pick.model}`;
      try {
        await this.pacer.waitTurn({ key: paceKey, signal: attemptSignal });
        const adapter = this.adapter({ ...pick.conn, models: [{ id: pick.model }] });
        const sendImages = pick.conn.provider === 'deepseek' ? [] : images;
        const msgFields = {
          ...(Array.isArray(messages) && messages.length ? { messages } : {}),
          ...(maxContextTokens > 0 ? { maxContextTokens } : {}),
        };
        let result;
        try {
          result = await callProvider(adapter, { prompt, system, ...msgFields, json, model: pick.model, images: sendImages, tools, toolChoice, requireTools, signal: attemptSignal, timeoutMs: attemptTimeoutMs, ...(defaultMaxTokens > 0 ? { maxTokens: defaultMaxTokens } : {}) });
        } catch (imgErr) {
          const msg = String(imgErr?.message || '');
          const affordMatch = Number(imgErr?.status || 0) === 402 ? msg.match(/can only afford\s+(\d+)/i) : null;
          if (affordMatch && Number(affordMatch[1]) >= 256) {
            const capped = Math.max(256, Math.min(4096, Number(affordMatch[1]) - 64));
            await this.pacer.waitTurn({ key: paceKey, signal: attemptSignal });
            result = await callProvider(adapter, { prompt, system, ...msgFields, json, model: pick.model, images: sendImages, tools, toolChoice, requireTools, signal: attemptSignal, timeoutMs: attemptTimeoutMs, maxTokens: capped });
          } else if (sendImages?.length && (imgErr?.status === 400 || /image|vision|multimodal|media|content.*string/i.test(msg))) {
            await this.pacer.waitTurn({ key: paceKey, signal: attemptSignal });
            result = await callProvider(adapter, { prompt, system, ...msgFields, json, model: pick.model, images: [], tools, toolChoice, requireTools, signal: attemptSignal, timeoutMs: attemptTimeoutMs, ...(defaultMaxTokens > 0 ? { maxTokens: defaultMaxTokens } : {}) });
          } else {
            throw imgErr;
          }
        }
        this.pacer.noteSuccess(paceKey);
        this.rateTracker.recordCall(paceKey, modelKey, {
          ok: true,
          durationMs: result?.durationMs || Math.max(1, Date.now() - attemptStarted),
          tokens: result?.tokens || estimatedTokens,
          rateLimits: result?.rateLimits || null,
        });
        this.markModelVerified(pick.conn.id, pick.model, result);
        if (stickyKey) this.noteStickySuccess(stickyKey, pick);
        this._lastRouteSelection = {
          model: pick.model,
          provider: pick.conn?.provider,
          tier: pick.tier || modelTier(pick.model),
          pool: pick.pool || (isLockedSelection ? 'manual' : 'auto'),
          selectedReason: pick.selectedReason || (isLockedSelection ? 'user_locked' : 'auto'),
          sticky: pick.selectedReason === 'sticky_session',
          at: Date.now(),
        };
        if (pick.budgetNotice) {
          result.budgetNotice = pick.budgetNotice;
        }
        if (tries > 1) {
          result.fallbackFrom = errors[0]?.split(':')[0] || null;
          result.fallbackReason = providerErrors[0]?.code || 'FALLBACK';
        }
        return result;
      } catch (err) {
        if (err?.code === 'AI_CANCELLED' || err?.budgetBlocked) throw err;
        const inferredClass = classifyProviderError(err, err?.status || 0, err?.headers || null);
        const cls = err.classify
          ? (err.classify.accountWide || err.classify.subCode || err.classify.code === 'QUOTA_EXHAUSTED'
            ? err.classify
            : ((inferredClass.code === 'QUOTA_EXHAUSTED' || inferredClass.accountWide) ? inferredClass : err.classify))
          : inferredClass;
        const retryAfterMs = Number(cls.retryAfterMs || err?.retryAfterMs || 0);
        const errText = String(err?.message || cls.user || '');
        const isAccountOutOfBalance = Number(err?.status || 0) === 402
          || /insufficient[_ -]?(?:balance|credit)|out of credits|no credits remaining|billing[_ -]?(?:hard[_ -]?limit|disabled)/i.test(errText)
          || /more than your balance|needs about \$[0-9]|top[ -]?up|complete a quest|low[_ -]?balance|agent_low_balance/i.test(errText);
        this.rateTracker.recordCall(paceKey, modelKey, { ok: false, durationMs: Math.max(1, Date.now() - attemptStarted), tokens: 0, rateLimits: cls.rateLimits || null });
        // Half-Open Circuit Breaker cooldowns:
        // - 10 min for transient 503 / rate-limit errors (so S/A models automatically probe after 10 min)
        // - 15 min for QUOTA_EXHAUSTED / account invalidation (recovering top S/A model after 15 min)
        const errStatus = Number(err?.status || 0);
        const isToolGenFailed = cls.code === 'TOOL_GENERATION_FAILED' || errStatus === 422;
        const isEmptyOutput = cls.code === 'EMPTY_OUTPUT'
          || /returned empty output|empty response/i.test(errText);
        const isReasoningExhausted = isEmptyOutput && (err?.finishReason === 'length' || /finish_reason:\s*length/i.test(errText));
        const isTransientOutage = cls.code === 'RATE_LIMITED'
          || errStatus === 429
          || errStatus === 503
          || isToolGenFailed
          || isEmptyOutput
          || cls.code === 'PROVIDER_TEMPORARY_ERROR'
          || cls.code === 'TIMEOUT'
          || cls.code === 'NETWORK_ERROR';
        if (isEmptyOutput) {
          this._efficiency.emptyOutputRetries += 1;
        }
        if (stickyKey && (
          isTransientOutage
          || isEmptyOutput
          || isToolGenFailed
          || cls.code === 'QUOTA_EXHAUSTED'
          || cls.code === 'INVALID_CREDENTIAL'
          || isAccountOutOfBalance
          || errStatus === 401
          || errStatus === 402
        )) {
          this.evictSticky(stickyKey, pick);
        }
        if (isReasoningExhausted && !isLockedSelection) {
          // Skip sibling dated snapshots (e.g. -1214, -1017) of the same reasoning-exhausted model in this call.
          failedModelStems.add(`${pick.conn.id}:${baseModelStem(pick.model)}`);
        }
        const hasEffectiveStateLock = Boolean(st.lockPreferredModel && (String(st.preferredModel || '').trim() || preferred.length > 0));
        if (cls.code === 'RATE_LIMITED' || errStatus === 429) {
          const cdMs = retryAfterMs > 0 ? retryAfterMs : COOLDOWN_TRANSIENT_MS;
          this.pacer.noteRateLimit(modelKey, err);
          this.rateTracker.setCooldown(modelKey, { retryAfterMs: cdMs, reason: 'rate_limit', source: retryAfterMs ? 'retry-after' : 'default-10m' });
          this.markModelQuotaCooldown(pick.conn.id, pick.model, cdMs, 'rate_limit');
        } else if (isTransientOutage && !isLockedSelection && !hasEffectiveStateLock) {
          const isFlashTempBlip = cls.code === 'PROVIDER_TEMPORARY_ERROR'
            && errStatus !== 503
            && errStatus !== 429
            && !retryAfterMs
            && !isReasoningExhausted
            && /flash/i.test(String(pick.model || ''))
            && !/lite/i.test(String(pick.model || ''));
          const useShortCd = isFlashTempBlip || isToolGenFailed || (isEmptyOutput && !isReasoningExhausted);
          const cdMs = retryAfterMs > 0
            ? retryAfterMs
            : (useShortCd ? COOLDOWN_FLASH_TEMP_MS : COOLDOWN_TRANSIENT_MS);
          const cdReason = isReasoningExhausted
            ? 'empty_length'
            : (isEmptyOutput ? 'empty_output' : (isToolGenFailed ? 'tool_gen_failed' : (isFlashTempBlip ? 'flash_temp' : 'transient_503')));
          const cdSource = retryAfterMs > 0 ? 'retry-after' : (useShortCd ? 'flash-temp-90s' : 'default-10m');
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
          // NEVER probe sibling models when the error is account-wide (e.g. OpenRouter free-models-per-day).
          const isFreeDailyAccountWide = Boolean(cls.accountWide && cls.subCode === 'FREE_DAILY_LIMIT');
          const isAccountWideKeyExhausted = Boolean(cls.accountWide && cls.code === 'QUOTA_EXHAUSTED' && !isFreeDailyAccountWide);
          const paidModelsAllowedHere = !isAccountWideKeyExhausted && isMultiTierProvider(pick.conn.provider) && !isProviderFreeOptimized(st, pick.conn.provider);
          let scheduledExtra = false;
          if (!isLockedSelection && !hasEffectiveStateLock && !isFreeDailyAccountWide && !isAccountWideKeyExhausted) {
            const alreadyQueued = Number(quotaFallbackQueuedByConn.get(pick.conn.id) || 0);
            const remainingBudget = Math.max(0, 2 - alreadyQueued);
            if (remainingBudget > 0) {
              const state = this.state();
              const connection = state.connections.find((c) => c.id === pick.conn.id);
              const enforceStrongProbe = (effectivePreferredTier === 'strong' || preferStrongModel === true || isPlanningTask(task) || ((isAgentStrengthTask(task) || requireTools) && allowModelEscalation !== false)) && !isLockedSelection && !hasEffectiveStateLock && callerLockModel !== true;
              const extraProbes = connection
                ? pickLowerTierQuotaFallbacks(connection, pick.model, {
                    maxCount: remainingBudget,
                    excludeModels: new Set([...triedSet, ...[...queuedKeys].filter((k) => k.startsWith(`${pick.conn.id}:`)).map((k) => k.slice(pick.conn.id.length + 1))]),
                    requireTools,
                    freeOnly: isProviderFreeOptimized(st, pick.conn.provider),
                    includeTrial: Boolean(st.preferredProvider && String(st.preferredProvider).toLowerCase() === String(pick.conn.provider).toLowerCase()),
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

          const hasPendingSameConn = !isFreeDailyAccountWide && !isAccountWideKeyExhausted && picks.slice(idx + 1).some((p) => p.conn.id === pick.conn.id && !badConnections.has(p.conn.id));
          if (cls.code === 'QUOTA_EXHAUSTED' || isAccountOutOfBalance) {
            const state = this.state();
            const connection = state.connections.find((c) => c.id === pick.conn.id);
            const paidModelOnMultiTier = !isAccountWideKeyExhausted
              && connection
              && isMultiTierProvider(connection.provider)
              && !isFreeModel({ id: pick.model }, connection.provider)
              && connectionHasUsableFreeModels(connection);
            if (isFreeDailyAccountWide) {
              if (connection) {
                connection.freeQuotaCooldownUntil = Math.max(Number(connection.freeQuotaCooldownUntil || 0), Date.now() + cdMs);
                connection.freeQuotaLastError = cls.user;
                if (isMultiTierProvider(connection.provider)) {
                  // Do NOT poison paid models on multi-tier providers (e.g. OpenRouter) when only :free daily quota is exhausted.
                  if (isLegacyFreeDailyConnectionCooldown(connection)) {
                    delete connection.quotaCooldownUntil;
                    connection.healthState = 'HEALTHY';
                  }
                } else {
                  connection.lastError = cls.user;
                  connection.healthState = 'QUOTA_EXCEEDED';
                  connection.quotaCooldownUntil = Math.max(Number(connection.quotaCooldownUntil || 0), Date.now() + cdMs);
                }
                this.save(state);
              }
              if (!paidModelsAllowedHere) badConnections.add(pick.conn.id);
            } else if (isAccountWideKeyExhausted || (!scheduledExtra && !hasPendingSameConn && !paidModelOnMultiTier)) {
              if (connection) {
                connection.lastError = isAccountWideKeyExhausted ? cls.user : 'Quota exhausted';
                connection.healthState = 'QUOTA_EXCEEDED';
                connection.quotaCooldownUntil = Math.max(Number(connection.quotaCooldownUntil || 0), Date.now() + cdMs);
                this.save(state);
              }
              badConnections.add(pick.conn.id);
            }
          }
        }
        seenClasses.add(cls.code);
        const cooldownMeta = classifyCooldown({
          status: errStatus || (cls.code === 'INVALID_CREDENTIAL' ? 401 : cls.code === 'PERMISSION_DENIED' ? 403 : cls.code === 'QUOTA_EXHAUSTED' ? 402 : cls.code === 'RATE_LIMITED' ? 429 : 0),
          code: cls.code,
          message: errText,
          headers: err?.headers || null,
        });
        const providerError = {
          provider: pick.conn.provider,
          connectionId: pick.conn.id,
          model: pick.model,
          code: cls.code,
          category: cooldownMeta.code,
          status: Number(err?.status || 0) || null,
          ...(retryAfterMs > 0 ? { retryAfterMs } : {}),
          message: String(cls.user || err?.message || 'Provider request failed').slice(0, 240),
        };
        providerErrors.push(providerError);
        errors.push(`${pick.conn.provider}/${pick.model}: ${cls.user}`);
        // A transport-level network failure affects the connection, not just one model.
        // Quarantine this connection for the remainder of the current request so AUTO
        // routing can move to another provider instead of retrying sibling models on
        // the same broken network path. This is in-memory for this request only and
        // does not mislabel the credential as invalid or quota-exhausted.
        if (cls.code === 'NETWORK_ERROR') badConnections.add(pick.conn.id);
        const currentConnRow = this.state().connections.find((c) => c.id === pick.conn.id);
        const isAccountWideDenied = cls.code === 'PERMISSION_DENIED' && Boolean(cls.accountWide);
        const isAccountWideQuota = cls.code === 'QUOTA_EXHAUSTED' && Boolean(cls.accountWide) && cls.subCode !== 'FREE_DAILY_LIMIT';
        const skipConnError = !isAccountWideQuota && (
          ((cls.code === 'QUOTA_EXHAUSTED' || isAccountOutOfBalance)
            && isMultiTierProvider(pick.conn.provider)
            && !isFreeModel({ id: pick.model }, pick.conn.provider)
            && connectionHasUsableFreeModels(currentConnRow))
          || (cls.code === 'PERMISSION_DENIED' && !isAccountWideDenied && canOtherModelsWorkOnConn(currentConnRow, pick.model))
        );
        if (!skipConnError) {
          const markStatus = (cls.code === 'INVALID_CREDENTIAL' || cls.subCode === 'MANAGEMENT_KEY') ? 'INVALID' : 'ERROR';
          this.markError(pick.conn.id, cls.user, markStatus, cls.code);
        }
        if (isLockedSelection) {
          const lockedRefKey = `${pick.conn.provider}:${pick.model}`;
          // A user-locked model is a strict single-attempt selection. A 429 is
          // surfaced with retryAfterMs so the caller can pause/resume deliberately;
          // never issue a hidden second request to the same locked model.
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
            ref: lockedRefKey,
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
              const discConn = this.state().connections.find((c) => c.id === pick.conn.id) || pick.conn;
              const liveModels = await this.discover(discConn, { force: true, allowFallback: false });
              const enforceStrongNow = (isAgentStrengthTask(task) || requireTools) && !isLockedSelection && !hasEffectiveStateLock;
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
          const enforceStrongBackup = (effectivePreferredTier === 'strong' || preferStrongModel === true || isPlanningTask(task) || ((isAgentStrengthTask(task) || requireTools) && allowModelEscalation !== false)) && !isLockedSelection && !hasEffectiveStateLock && callerLockModel !== true;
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
          if (cls.accountWide) {
            badConnections.add(pick.conn.id);
            const coolMs = 60 * 60 * 1000;
            this.rateTracker?.setCooldown?.(paceKey, { retryAfterMs: coolMs, reason: 'PERMISSION_DENIED', source: 'account-auth' });
            try {
              const stPerm = this.state();
              const permRow = (stPerm.connections || []).find((c) => c.id === pick.conn.id);
              if (permRow) {
                permRow.healthState = 'AUTH_ERROR';
                permRow.status = 'INVALID';
                permRow.quotaCooldownUntil = Math.max(Number(permRow.quotaCooldownUntil || 0), Date.now() + coolMs);
                permRow.lastError = String(cls.user || 'Account verification required.').slice(0, 240);
                permRow.lastErrorCode = 'PERMISSION_DENIED';
                this.save(stPerm);
              }
            } catch { /* ignore persistence errors */ }
            continue;
          }
          this.markModelUnavailable?.(pick.conn.id, pick.model, COOLDOWN_QUOTA_MS);
          const freshConn403 = this.state().connections.find((c) => c.id === pick.conn.id);
          if (!canOtherModelsWorkOnConn(freshConn403, pick.model)) {
            badConnections.add(pick.conn.id);
          }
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
          && /invalid_model|invalid model|model[_\s-]*not[_\s-]*found|unknown model|unsupported model|no such model|does not exist|only available through the interactions api|not supported for generatecontent/i.test(errMsgStr);
        if (invalidModel400) {
          this.markModelUnavailable?.(pick.conn.id, pick.model, COOLDOWN_QUOTA_MS);
          continue;
        }
        if (errStatus === 400 || /\bHTTP 400\b/.test(errMsgStr)) break;
        if (tries === 1 && isLockedSelection && !isTransient(cls.code) && cls.code !== 'MODEL_OR_ENDPOINT_UNAVAILABLE') break;
        continue;
      }
    }

    // Last-resort runtime failover: if >= 1 S/A/B candidate actually ran and ALL failed at runtime
    // (e.g. deprecated 404, per-model 429, 503, timeout), try up to 2 healthy lightweight models on
    // non-exhausted connections (never touching locked selections, invalid keys, or exhausted keys).
    const hasEffectiveLockAfterLoop = Boolean(st.lockPreferredModel && (String(st.preferredModel || '').trim() || preferred.length > 0));
    const allRuntimeFailures = tries >= 1
      && !cancelSignal?.aborted
      && !isLockedSelection
      && !hasEffectiveLockAfterLoop
      && callerLockModel !== true
      && providerErrors.some((e) => ['RATE_LIMITED', 'PROVIDER_TEMPORARY_ERROR', 'TIMEOUT', 'NETWORK_ERROR', 'MODEL_OR_ENDPOINT_UNAVAILABLE', 'QUOTA_EXHAUSTED'].includes(e.code));
    if (allRuntimeFailures) {
      const nowLr = Date.now();
      const lrFreeOnly = Boolean(st.freeOnly) || st.aiUsageLevel === 'free';
      const lrAllowPaid = lrFreeOnly
        ? false
        : (allowPaidFallback != null ? Boolean(allowPaidFallback) : (st.aiUsageLevel === 'paid' || st.allowPaidFallback === true));
      const allConnsLr = (this.state().connections || []).filter((c) => this.key(c) && c.status !== 'INVALID' && c.healthState !== 'AUTH_ERROR');
      const lrHasNonPaidConn = allConnsLr.some((c) => {
        const ce = catalogEntry(c.provider);
        const tl = c.pricingTier || ce?.pricingTier || mapPricingTier(ce?.tier, { isLocal: c.provider === 'ollama' });
        return !isPaidTier(tl);
      });
      const lrCandidates = [];
      for (const conn of allConnsLr) {
        if (badConnections.has(conn.id)) continue;
        if (getEffectiveAccountQuotaCooldownUntil(conn) > nowLr) continue;
        const ce = catalogEntry(conn.provider);
        const tl = conn.pricingTier || ce?.pricingTier || mapPricingTier(ce?.tier, { isLocal: conn.provider === 'ollama' });
        const connIsPaid = isPaidTier(tl);
        if (connIsPaid && (lrFreeOnly || (!lrAllowPaid && lrHasNonPaidConn))) continue;
        const connFreeOpt = isProviderFreeOptimized(st, conn.provider) || (!lrAllowPaid && isMultiTierProvider(conn.provider));
        const includeTrialLr = Boolean(st.preferredProvider && String(st.preferredProvider).toLowerCase() === String(conn.provider || '').toLowerCase());
        const lrModels = normalizeModelsState(conn.models).filter((m) => (
          m?.id
          && !queuedKeys.has(`${conn.id}:${m.id}`)
          && isChatCapableModelId(m.id)
          && !m.deprecated
          && isModelUsableNow(m)
          && !(Number(m.quotaCooldownUntil || 0) > nowLr)
          && (!(lrFreeOnly || connFreeOpt) || isFreeModel(m, conn.provider, { includeTrial: includeTrialLr }))
          && (!requireTools ? !isToolCallOnlyModelId(m.id) : modelSupportsTools(m, { provider: conn.provider }))
        ));
        lrModels.sort((a, b) => {
          const av = a.verified === true ? 1 : 0;
          const bv = b.verified === true ? 1 : 0;
          if (av !== bv) return bv - av;
          const af = /flash-lite-latest/i.test(a.id) ? 1 : 0;
          const bf = /flash-lite-latest/i.test(b.id) ? 1 : 0;
          if (af !== bf) return bf - af;
          return modelTierRank(b.id) - modelTierRank(a.id);
        });
        for (const m of lrModels.slice(0, 2)) {
          lrCandidates.push({ conn, model: m.id, verified: m.verified === true });
        }
      }
      for (const lr of lrCandidates.slice(0, 2)) {
        if (cancelSignal?.aborted || badConnections.has(lr.conn.id)) break;
        const lrMs = isPlanningFast ? 20_000 : (isCodeOrAgent ? 30_000 : 15_000);
        const ownLr = AbortSignal.timeout(lrMs);
        const lrSignal = cancelSignal ? AbortSignal.any([ownLr, cancelSignal]) : ownLr;
        const lrStarted = Date.now();
        const paceKeyLr = pacerKeyForConnection(lr.conn);
        const modelKeyLr = `${paceKeyLr}:${lr.model}`;
        try {
          tries += 1;
          await this.pacer.waitTurn({ key: paceKeyLr, signal: lrSignal });
          const adapterLr = this.adapter({ ...lr.conn, models: [{ id: lr.model }] });
          const sendImagesLr = lr.conn.provider === 'deepseek' ? [] : images;
          const resLr = await callProvider(adapterLr, {
            prompt, system, json, model: lr.model, images: sendImagesLr, tools, toolChoice, requireTools,
            signal: lrSignal, timeoutMs: lrMs, ...(defaultMaxTokens > 0 ? { maxTokens: defaultMaxTokens } : {}),
          });
          this.pacer.noteSuccess(paceKeyLr);
          this.rateTracker.recordCall(paceKeyLr, modelKeyLr, {
            ok: true,
            durationMs: resLr?.durationMs || Math.max(1, Date.now() - lrStarted),
            tokens: resLr?.tokens || estimatedTokens,
            rateLimits: resLr?.rateLimits || null,
          });
          this.markModelVerified(lr.conn.id, lr.model, resLr);
          if (stickyKey) this.noteStickySuccess(stickyKey, { conn: lr.conn, model: lr.model, ref: `${lr.conn.provider}:${lr.model}` });
          this._lastRouteSelection = {
            model: lr.model,
            provider: lr.conn?.provider,
            tier: modelTier(lr.model),
            pool: 'last_resort_fallback',
            selectedReason: 'stronger_models_unavailable',
            sticky: false,
            at: Date.now(),
          };
          resLr.budgetNotice = budgetNoticeForModel(lr.model) || 'Using lightweight fallback model because stronger models are temporarily unavailable.';
          resLr.usedLastResortFallback = true;
          resLr.fallbackFrom = errors[0]?.split(':')[0] || null;
          resLr.fallbackReason = providerErrors[0]?.code || 'FALLBACK';
          return resLr;
        } catch (lrErr) {
          if (lrErr?.code === 'AI_CANCELLED' || lrErr?.budgetBlocked) throw lrErr;
          const lrCls = classifyProviderError(lrErr, lrErr?.status || 0, lrErr?.headers || null);
          this.rateTracker.recordCall(paceKeyLr, modelKeyLr, { ok: false, durationMs: Math.max(1, Date.now() - lrStarted), tokens: 0, rateLimits: lrCls.rateLimits || null });
          if (lrCls.code === 'INVALID_CREDENTIAL' || lrCls.accountWide) {
            badConnections.add(lr.conn.id);
          } else if (lrCls.code === 'RATE_LIMITED' || lrCls.code === 'PROVIDER_TEMPORARY_ERROR' || lrCls.code === 'TIMEOUT') {
            this.markModelQuotaCooldown(lr.conn.id, lr.model, lrCls.retryAfterMs || COOLDOWN_TRANSIENT_MS, 'last_resort_fail');
          } else if (lrCls.code === 'MODEL_OR_ENDPOINT_UNAVAILABLE') {
            this.markModelUnavailable(lr.conn.id, lr.model, COOLDOWN_QUOTA_MS);
          }
          seenClasses.add(lrCls.code);
          providerErrors.push({
            provider: lr.conn.provider,
            connectionId: lr.conn.id,
            model: lr.model,
            code: lrCls.code,
            status: Number(lrErr?.status || 0) || null,
            message: String(lrCls.user || lrErr?.message || 'Fallback model failed').slice(0, 240),
          });
          errors.push(`${lr.conn.provider}/${lr.model}: ${lrCls.user}`);
        }
      }
    }

    const has402 = providerErrors.some((e) => Number(e?.status) === 402);
    const finalCode = seenClasses.has('QUOTA_EXHAUSTED')
      ? (has402 ? 'BILLING_LIMIT' : 'AI_QUOTA')
      : seenClasses.has('RATE_LIMITED')
        ? 'AI_RATE_LIMIT'
        : seenClasses.has('CONTEXT_OVERFLOW')
          ? 'CONTEXT_OVERFLOW'
          : seenClasses.has('TOOL_GENERATION_FAILED')
            ? 'TOOL_PROTOCOL_ERROR'
            : seenClasses.has('MALFORMED_JSON')
              ? 'MALFORMED_JSON'
              : seenClasses.has('TIMEOUT') && !seenClasses.has('INVALID_CREDENTIAL')
                ? 'AI_TIMEOUT'
                : (seenClasses.has('PROVIDER_TEMPORARY_ERROR') || seenClasses.has('NETWORK_ERROR')) && !seenClasses.has('INVALID_CREDENTIAL')
                  ? 'AI_UNAVAILABLE'
                  : seenClasses.has('INVALID_CREDENTIAL') || seenClasses.has('PERMISSION_DENIED')
                    ? 'AI_AUTH'
                    : seenClasses.has('MODEL_OR_ENDPOINT_UNAVAILABLE')
                      ? 'AI_MODEL_UNAVAILABLE'
                      : 'AI_UNAVAILABLE';
    const maxRetryAfterMs = providerErrors.reduce((m, e) => Math.max(m, Number(e.retryAfterMs || 0)), 0);
    throw Object.assign(new Error(errors.join(' | ') || 'No verified AI model is available'), {
      code: finalCode,
      status: has402 ? 402 : (providerErrors.length === 1 ? Number(providerErrors[0].status || 0) : 0),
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
    const wasLegacyFreeDaily = isLegacyFreeDailyConnectionCooldown(row);
    row.status = 'VERIFIED';
    row.healthState = 'HEALTHY';
    row.circuitState = 'CLOSED';
    row.lastVerified = nowIso;
    row.lastError = null;
    row.lastErrorCode = '';
    delete row.revoked;
    if (isMultiTierProvider(row.provider)) {
      if (isFreeModel({ id: modelId }, row.provider)) {
        delete row.freeQuotaCooldownUntil;
        delete row.freeQuotaLastError;
      }
      if (wasLegacyFreeDaily) {
        const legacyUntil = Number(row.quotaCooldownUntil || 0);
        if (legacyUntil > Date.now() && !isFreeModel({ id: modelId }, row.provider)) {
          row.freeQuotaCooldownUntil = Math.max(Number(row.freeQuotaCooldownUntil || 0), legacyUntil);
        }
      }
      delete row.quotaCooldownUntil;
    } else {
      delete row.quotaCooldownUntil;
    }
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
    } else if (errorCode === 'PERMISSION_DENIED' && Array.isArray(row.models) && row.models.length > 1) {
      // A single-model 403 on a multi-model provider must NOT permanently poison-pill the connection as AUTH_ERROR.
      row.healthState = 'DEGRADED';
    } else if (errorCode) {
      row.healthState = mapErrorToHealthState(errorCode);
    }
    if (errorCode === 'INVALID_CREDENTIAL' && Array.isArray(row.keys)) {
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
  st.routingMode = normalizeRoutingMode(st.routingMode);
  st.autoTier = normalizeAutoTier(st.autoTier);
  st.aiUsageLevel = (st.aiUsageLevel === 'free' || st.aiUsageLevel === 'paid') ? st.aiUsageLevel : '';
  st.freeOnly = Boolean(st.freeOnly);
  st.providerFreeMode = normalizeProviderFreeMode(st.providerFreeMode);
  if (typeof st.allowCrossProvider === 'boolean') {
    st.strictProvider = !st.allowCrossProvider;
  } else if (typeof st.strictProvider === 'boolean') {
    st.allowCrossProvider = !st.strictProvider;
  } else {
    st.strictProvider = true;
    st.allowCrossProvider = false;
  }
  st.lockPreferredModel = Boolean(st.lockPreferredModel);
  st.allowPaidFallback = st.freeOnly ? false : (typeof st.allowPaidFallback === 'boolean' ? st.allowPaidFallback : false);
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
export function pickLowerTierQuotaFallbacks(connection, failedModelId, { maxCount = 2, excludeModels = new Set(), requireTools = false, freeOnly = false, includeTrial = false, rng = Math.random } = {}) {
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
    && (!freeOnly || isFreeModel(m, connection?.provider, { includeTrial }))
    && (requireTools ? modelSupportsTools(m, { provider: connection?.provider }) : !isToolCallOnlyModelId(m.id))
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

function capDiscoveredModels(list = [], { provider = '', existingModels = [], limit = 400 } = {}) {
  const items = Array.isArray(list) ? list : [];
  if (items.length <= limit) {
    return [...items].sort((a, b) => scoreModel(b, 'medium', { provider }) - scoreModel(a, 'medium', { provider }));
  }
  const pinnedIds = new Set();
  for (const m of Array.isArray(existingModels) ? existingModels : []) {
    const id = String(m?.id || m || '').trim().toLowerCase();
    if (id && (m?.manual || m?.verified)) pinnedIds.add(id);
  }
  const prio = (m) => {
    const id = String(m?.id || '').toLowerCase();
    if (pinnedIds.has(id)) return 3;
    if (id === 'openrouter/free' || id === 'auto') return 3;
    if (isFreeModel(m, provider) || /:free$/i.test(id)) return 2;
    return 1;
  };
  return [...items]
    .sort((a, b) => {
      const pDiff = prio(b) - prio(a);
      if (pDiff !== 0) return pDiff;
      return scoreModel(b, 'medium', { provider }) - scoreModel(a, 'medium', { provider });
    })
    .slice(0, limit);
}

function normalizeModels(raw, provider) {
  const seen = new Set();
  const mapped = (raw || []).map((m) => {
    const id = String(typeof m === 'string' ? m : (m.id || m.name || '')).replace(/^models\//, '').trim();
    if (!id || !isChatCapableModelId(id)) return null;
    const lk = id.toLowerCase();
    if (seen.has(lk)) return null;
    seen.add(lk);
    const rawPricing = typeof m === 'object' ? (m.pricing || m.raw?.pricing || null) : null;
    const pIn = rawPricing ? Number(rawPricing.prompt ?? rawPricing.input ?? NaN) : NaN;
    const pOut = rawPricing ? Number(rawPricing.completion ?? rawPricing.output ?? NaN) : NaN;
    const cleanPricing = (Number.isFinite(pIn) && Number.isFinite(pOut)) ? { prompt: pIn, completion: pOut } : undefined;
    const isFree = (/:free$/i.test(id) || /^openrouter\/free$/i.test(id))
      ? true
      : (cleanPricing ? (cleanPricing.prompt === 0 && cleanPricing.completion === 0) : (typeof m === 'object' && typeof m.isFree === 'boolean' ? m.isFree : undefined));
    return {
      id,
      displayName: typeof m === 'object' ? (m.displayName || id) : id,
      family: inferFamily(id),
      available: true,
      verified: false,
      capabilities: normalizeCaps(m, id, provider),
      contextWindow: typeof m === 'object' ? (m.contextWindow || m.context_length || m.inputTokenLimit || null) : null,
      ...(cleanPricing ? { pricing: cleanPricing } : {}),
      ...(isFree !== undefined ? { isFree } : {}),
      lastVerified: null,
      source: 'discovery',
    };
  }).filter(Boolean);
  return capDiscoveredModels(mapped, { provider, limit: 400 });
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

function orderProbeModels(models, explicitModel = '', { provider = '', preferPaid = false } = {}) {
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
  const cleanChat = chatOnly.filter((m) => {
    const id = String(m?.id || m || '');
    return !id.startsWith('~') && !isLastResortModel(id);
  });
  const pool = cleanChat.length ? cleanChat : chatOnly;
  const prov = String(provider || '').trim().toLowerCase();
  // On multi-tier providers (e.g. OpenRouter), probe free models FIRST unless free daily quota is exhausted and paid balance is available.
  if (isMultiTierProvider(prov)) {
    if (preferPaid) {
      const paidPool = pool.filter((m) => !isFreeModel(typeof m === 'object' ? m : { id: m }, prov));
      const paidLight = [...paidPool].sort((a, b) => modelTierRank(a?.id || a) - modelTierRank(b?.id || b));
      for (const m of paidLight.slice(0, 5)) push(m?.id || m);
    } else {
      const freePool = pool.filter((m) => isFreeModel(typeof m === 'object' ? m : { id: m }, prov));
      if (freePool.length) {
        const routerFree = freePool.find((m) => String(m?.id || m || '').toLowerCase() === 'openrouter/free');
        if (routerFree) push(routerFree?.id || routerFree);
        const freeStrong = [...freePool].sort((a, b) => compareModelsForTask(a, b, { task: 'AGENT_CREATE' }));
        const freeLight = [...freePool].sort((a, b) => modelTierRank(a?.id || a) - modelTierRank(b?.id || b));
        if (freeStrong[0]) push(freeStrong[0]?.id || freeStrong[0]);
        if (freeLight[0]) push(freeLight[0]?.id || freeLight[0]);
        for (const m of freeStrong) push(m?.id || m);
      }
    }
  }
  // Always include strongest tier tool-calling model AND lightest chat model as fallbacks.
  const strongest = [...pool].sort((a, b) => compareModelsForTask(a, b, { task: 'AGENT_CREATE' }));
  const lightest = [...pool].sort((a, b) => modelTierRank(a?.id || a) - modelTierRank(b?.id || b));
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
  if (n === 'openrouter/free') s += requireTools ? 0 : 25;
  if (n.startsWith('~')) s -= 45;
  // Unverified community proxy aliases (e.g. Pollinations community/*) must not outrank official models.
  if (n.startsWith('community/') && model.verified !== true) s -= 55;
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
export function baseModelStem(modelId = '') {
  return String(modelId || '')
    .trim()
    .toLowerCase()
    .replace(/^~/, '')
    .replace(/:free$/i, '')
    .replace(/-(?:\d{4}|\d{8}|latest|exp|preview|beta)$/i, '');
}

export function diversifyLadderByConnection(picks, max = 4) {
  if (!Array.isArray(picks) || !picks.length) return [];
  const limit = Math.max(1, max);
  const seen = new Set();
  const usedConns = new Set();
  const usedStems = new Set();
  const firstPerConn = [];
  const distinctStemRest = [];
  const duplicateStemRest = [];
  for (const p of picks) {
    const connKey = String(p?.conn?.id || p?.conn?.provider || '');
    const key = `${connKey}:${p.model}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const stemKey = `${connKey}:${baseModelStem(p.model)}`;
    if (!usedConns.has(connKey)) {
      usedConns.add(connKey);
      usedStems.add(stemKey);
      firstPerConn.push(p);
    } else if (!usedStems.has(stemKey)) {
      usedStems.add(stemKey);
      distinctStemRest.push(p);
    } else {
      duplicateStemRest.push(p);
    }
  }
  return [...firstPerConn, ...distinctStemRest, ...duplicateStemRest].slice(0, limit);
}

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
  return diversifyLadderByConnection([primary, ...sameFamilyOtherProv, ...otherFamilyOtherProv, ...sameConnRest], Math.max(1, max));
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
  constructor(conn) {
    this.conn = conn;
    this.name = 'anthropic';
    this.baseUrl = normalizeBaseUrl(conn?.baseUrl || conn?.config?.baseUrl || 'https://api.anthropic.com/v1') || 'https://api.anthropic.com/v1';
  }
  async ensureSafeUrl() {
    if (!this.baseUrl || this.baseUrl === 'https://api.anthropic.com/v1') return;
    await assertSafeEndpointHost(this.baseUrl, { allowPrivateLan: Boolean(this.conn?.allowPrivateLan), isLocalProvider: Boolean(this.conn?.isPersonalAiHub) });
  }
  buildRequest({ prompt = '', system = '', messages = null, json = false, model, images = [], tools = null, toolChoice = null, maxTokens = 0, maxContextTokens = 32768, stream = false } = {}) {
    const use = model || firstModel(this.conn);
    if (!use) throw new Error('Anthropic has no verified model yet.');
    const hasTools = Array.isArray(tools) && tools.length > 0 && !json;
    const forceAnyTool = hasTools && /^(?:any|required)$/i.test(String(toolChoice || ''));
    const effectiveMaxTokens = maxTokens > 0 ? Math.round(maxTokens) : ((hasTools || json) ? 8192 : 4096);
    const history = Array.isArray(messages) && messages.length
      ? normalizeMessages(messages, { system, maxContextTokens, reserveTokens: effectiveMaxTokens })
      : null;
    const systemParts = [];
    if (history) {
      for (const m of history) {
        if (m.role === 'system' && m.content) systemParts.push(String(m.content));
      }
    }
    if (!systemParts.length && system) systemParts.push(String(system));
    const imageBlocks = Array.isArray(images) && images.length
      ? images.map((i) => {
          const rawUrl = String(i?.dataUrl || i || '');
          const mimeMatch = rawUrl.match(/^data:([^;]+);base64,/i);
          const mediaType = i?.mimeType || i?.type || (mimeMatch ? mimeMatch[1] : 'image/png');
          const data = rawUrl.replace(/^data:[^;]+;base64,/i, '');
          return { type: 'image', source: { type: 'base64', media_type: mediaType, data } };
        })
      : [];
    let apiMessages = [];
    if (history) {
      for (const m of history) {
        if (m.role === 'system') continue;
        if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length && hasTools) {
          const blocks = [];
          const textVal = typeof m.content === 'string' ? m.content.trim() : '';
          if (textVal) blocks.push({ type: 'text', text: textVal });
          for (const tc of m.tool_calls) {
            const fnName = String(tc?.function?.name || tc?.name || '').trim();
            if (!fnName) continue;
            let input = tc?.function?.arguments ?? tc?.args ?? {};
            if (typeof input === 'string') { try { input = JSON.parse(input); } catch { input = {}; } }
            blocks.push({ type: 'tool_use', id: String(tc.id || `call_${fnName}`), name: fnName, input: (input && typeof input === 'object' && !Array.isArray(input)) ? input : {} });
          }
          if (blocks.length) {
            const prev = apiMessages[apiMessages.length - 1];
            if (prev && prev.role === 'assistant') {
              prev.content = Array.isArray(prev.content) ? [...prev.content, ...blocks] : [{ type: 'text', text: String(prev.content) }, ...blocks];
            } else {
              apiMessages.push({ role: 'assistant', content: blocks });
            }
          }
          continue;
        }
        if (m.role === 'tool' && m.tool_call_id && hasTools) {
          const block = { type: 'tool_result', tool_use_id: String(m.tool_call_id), content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '') };
          const prev = apiMessages[apiMessages.length - 1];
          if (prev && prev.role === 'user') {
            prev.content = Array.isArray(prev.content) ? [...prev.content, block] : [{ type: 'text', text: String(prev.content) }, block];
          } else {
            apiMessages.push({ role: 'user', content: [block] });
          }
          continue;
        }
        const role = m.role === 'assistant' ? 'assistant' : 'user';
        const textVal = m.role === 'tool'
          ? `[Tool Result${m.tool_call_id ? ` (${m.tool_call_id})` : ''}]\n${typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '')}`
          : (typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? ''));
        if (!textVal && !(role === 'assistant' && m.tool_calls?.length)) continue;
        const finalText = textVal || JSON.stringify(m.tool_calls || []);
        const prev = apiMessages[apiMessages.length - 1];
        if (prev && prev.role === role) {
          if (typeof prev.content === 'string') prev.content = `${prev.content}\n\n${finalText}`;
          else prev.content.push({ type: 'text', text: finalText });
        } else {
          apiMessages.push({ role, content: finalText });
        }
      }
    }
    if (!apiMessages.length) {
      const promptText = json ? `${prompt}\nReturn JSON only.` : String(prompt || '');
      apiMessages.push({ role: 'user', content: promptText });
    } else if (json && apiMessages[apiMessages.length - 1]?.role === 'user') {
      const last = apiMessages[apiMessages.length - 1];
      last.content = `${typeof last.content === 'string' ? last.content : ''}\nReturn JSON only.`;
    }
    if (imageBlocks.length) {
      const last = apiMessages[apiMessages.length - 1];
      if (last && last.role === 'user') {
        last.content = [...imageBlocks, { type: 'text', text: typeof last.content === 'string' ? last.content : JSON.stringify(last.content) }];
      } else {
        apiMessages.push({ role: 'user', content: [...imageBlocks, { type: 'text', text: String(prompt || 'See attached image.') }] });
      }
    }
    const systemText = systemParts.filter(Boolean).join('\n\n') || undefined;
    return {
      use,
      hasTools,
      body: {
        model: use,
        max_tokens: effectiveMaxTokens,
        ...(systemText ? { system: systemText } : {}),
        ...(stream ? { stream: true } : {}),
        ...(hasTools ? {
          tools: tools.map((t) => ({
            name: t.name,
            description: t.description || t.name,
            input_schema: t.parameters || { type: 'object', properties: {} },
          })),
          ...(forceAnyTool ? { tool_choice: { type: 'any' } } : {}),
        } : {}),
        messages: apiMessages,
      },
    };
  }
  async listModels() {
    await this.ensureSafeUrl();
    const out = [];
    const seen = new Set();
    let afterId = '';
    for (let page = 0; page < 5; page += 1) {
      const qs = new URLSearchParams({ limit: '1000' });
      if (afterId) qs.set('after_id', afterId);
      const res = await fetch(`${this.baseUrl}/models?${qs.toString()}`, {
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
  async *stream({ prompt = '', system = '', messages = null, json = false, model, images = [], tools = null, toolChoice = null, requireTools = false, signal = null, timeoutMs = 120000, maxTokens = 0, maxContextTokens = 32768 } = {}) {
    await this.ensureSafeUrl();
    const { use, hasTools, body } = this.buildRequest({ prompt, system, messages, json, model, images, tools, toolChoice, maxTokens, maxContextTokens, stream: true });
    const timeout = AbortSignal.timeout(timeoutMs > 0 ? timeoutMs : 120000);
    const combinedSignal = signal ? AbortSignal.any([timeout, signal]) : timeout;
    const send = (payload) => fetch(`${this.baseUrl}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream', 'x-api-key': this.conn.apiKey, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify(payload),
      signal: combinedSignal,
    });
    let res = await send(body);
    if (!res.ok && res.status === 400 && hasTools) {
      const errRaw = await res.text().catch(() => '');
      if (/tool|function|unsupported/i.test(errRaw)) {
        if (requireTools) {
          const cls = classifyProviderError(errRaw, res.status, res.headers);
          throw Object.assign(new Error(`Anthropic model "${use}" does not support native tool calling (HTTP 400)`), {
            code: 'MODEL_TOOL_CALLING_UNSUPPORTED',
            classify: { ...cls, code: 'MODEL_TOOL_CALLING_UNSUPPORTED' },
            status: res.status,
            headers: res.headers,
          });
        }
        const retryBody = { ...body };
        delete retryBody.tools;
        delete retryBody.tool_choice;
        res = await send(retryBody);
      } else {
        const cls = classifyProviderError(errRaw, res.status, res.headers);
        throw Object.assign(new Error(cls.user), { classify: cls, status: res.status, headers: res.headers });
      }
    }
    if (!res.ok) {
      const errRaw = await res.text().catch(() => '');
      const cls = classifyProviderError(errRaw, res.status, res.headers);
      throw Object.assign(new Error(cls.user), { classify: cls, status: res.status, headers: res.headers });
    }
    const toolBlocks = new Map();
    let inputTokens = 0;
    let outputTokens = 0;
    let stopReason = 'stop';
    for await (const frame of parseSseStream(res.body, { signal: combinedSignal })) {
      let evt;
      try { evt = JSON.parse(frame.data); } catch { continue; }
      const kind = evt?.type || frame.event;
      if (kind === 'message_start' && evt?.message?.usage) {
        inputTokens = Number(evt.message.usage.input_tokens || 0);
      } else if (kind === 'content_block_start') {
        const block = evt?.content_block;
        if (block?.type === 'tool_use') {
          toolBlocks.set(Number(evt.index ?? 0), { id: block.id || `call_${evt.index ?? 0}`, name: block.name || '', argsStr: '' });
        }
      } else if (kind === 'content_block_delta') {
        const delta = evt?.delta;
        if (delta?.type === 'text_delta' && delta.text) {
          yield createStreamChunk('text', { delta: delta.text, provider: 'anthropic', model: use });
        } else if (delta?.type === 'thinking_delta' && delta.thinking) {
          yield createStreamChunk('reasoning', { delta: delta.thinking, provider: 'anthropic', model: use });
        } else if (delta?.type === 'input_json_delta' && delta.partial_json) {
          const idx = Number(evt.index ?? 0);
          const entry = toolBlocks.get(idx);
          if (entry) entry.argsStr += delta.partial_json;
        }
      } else if (kind === 'content_block_stop') {
        const idx = Number(evt.index ?? 0);
        const entry = toolBlocks.get(idx);
        if (entry && entry.name) {
          let args = {};
          try { args = entry.argsStr ? JSON.parse(entry.argsStr) : {}; } catch { args = {}; }
          yield createStreamChunk('tool_call', { toolCall: { name: entry.name, args }, provider: 'anthropic', model: use });
          toolBlocks.delete(idx);
        }
      } else if (kind === 'message_delta') {
        if (evt?.delta?.stop_reason) stopReason = evt.delta.stop_reason;
        if (evt?.usage?.output_tokens != null) outputTokens = Number(evt.usage.output_tokens || 0);
      } else if (kind === 'error') {
        const msg = evt?.error?.message || 'Anthropic stream error';
        throw Object.assign(new Error(msg), { code: 'AI_STREAM_ERROR' });
      }
    }
    for (const entry of toolBlocks.values()) {
      if (!entry?.name) continue;
      let args = {};
      try { args = entry.argsStr ? JSON.parse(entry.argsStr) : {}; } catch { args = {}; }
      yield createStreamChunk('tool_call', { toolCall: { name: entry.name, args }, provider: 'anthropic', model: use });
    }
    if (inputTokens || outputTokens) {
      yield createStreamChunk('usage', {
        usage: { prompt_tokens: inputTokens, completion_tokens: outputTokens, total_tokens: inputTokens + outputTokens },
        provider: 'anthropic',
        model: use,
      });
    }
    yield createStreamChunk('done', { provider: 'anthropic', model: use, finishReason: stopReason });
  }
  async complete({ prompt = '', system = '', messages = null, json = false, model, images = [], tools = null, toolChoice = null, requireTools = false, signal = null, timeoutMs = 120000, maxTokens = 0, maxContextTokens = 32768 }) {
    await this.ensureSafeUrl();
    const started = Date.now();
    const { use, hasTools, body } = this.buildRequest({ prompt, system, messages, json, model, images, tools, toolChoice, maxTokens, maxContextTokens, stream: false });
    const timeout = AbortSignal.timeout(timeoutMs > 0 ? timeoutMs : 120000);
    const combinedSignal = signal ? AbortSignal.any([timeout, signal]) : timeout;
    const send = (payload) => fetch(`${this.baseUrl}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': this.conn.apiKey, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify(payload),
      signal: combinedSignal,
    });
    let res = await send(body);
    let raw = await res.text();
    if (!res.ok && res.status === 400 && hasTools && /tool|function|unsupported/i.test(raw)) {
      if (requireTools) {
        const cls = classifyProviderError(raw, res.status, res.headers);
        throw Object.assign(new Error(`Anthropic model "${use}" does not support native tool calling (HTTP 400)`), {
          code: 'MODEL_TOOL_CALLING_UNSUPPORTED',
          classify: { ...cls, code: 'MODEL_TOOL_CALLING_UNSUPPORTED' },
          status: res.status,
          headers: res.headers,
        });
      }
      const retryBody = { ...body };
      delete retryBody.tools;
      delete retryBody.tool_choice;
      res = await send(retryBody);
      raw = await res.text();
    }
    if (!res.ok) { const cls = classifyProviderError(raw, res.status, res.headers); throw Object.assign(new Error(cls.user), { classify: cls, status: res.status, headers: res.headers }); }
    const data = JSON.parse(raw);
    const toolCalls = (data.content || [])
      .filter((p) => p.type === 'tool_use' && p.name)
      .map((p) => ({ ...(p.id ? { id: String(p.id) } : {}), name: p.name, args: p.input || {} }));
    const reasoning = (data.content || [])
      .filter((p) => p.type === 'thinking' && p.thinking)
      .map((p) => String(p.thinking || '').trim())
      .filter(Boolean)
      .join('\n')
      .trim();
    const rawText = (data.content || []).filter((p) => p.type === 'text').map((p) => p.text || '').join('\n');
    const text = rawText || (toolCalls.length ? JSON.stringify({ toolCalls }) : '');
    if (!text) throw new Error('Anthropic returned an empty response');
    const totalTokens = (data.usage?.input_tokens || 0) + (data.usage?.output_tokens || 0);
    return {
      text,
      ...(reasoning ? { reasoning } : {}),
      ...(toolCalls.length ? { toolCalls } : {}),
      provider: 'anthropic',
      model: use,
      durationMs: Date.now() - started,
      tokens: totalTokens || null,
      finishReason: data.stop_reason || null,
      usage: { promptTokens: data.usage?.input_tokens || null, completionTokens: data.usage?.output_tokens || null, totalTokens: totalTokens || null, source: totalTokens ? 'measured' : 'unknown' },
      rawMeta: { key: maskKey(this.conn.apiKey) },
    };
  }
}
