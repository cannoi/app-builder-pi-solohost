/**
 * Unified AI Panel Coordinator Service (`PanelService`).
 * - Single entry backing both `POST /api/panel/chat` and `POST /api/ai/chat`
 * - Independent Panel Model Selection (Auto | Follow Builder | provider:modelId) without mutating Builder Hub
 * - Runtime one-shot fallback to Auto with transparent localized notice
 * - Workspace-isolated persistent conversation, rolling summary, projectDigest, autonomyLevel
 * - Upgraded Read Tools loop (native tool calling + JSON fallback, parallel execution, dedupe, Evidence Ledger)
 * - 3 Chat Lanes: Direct Diagnosis | Quick Fix | Full Plan
 * - Pre-plan Recon + Evidence Pack handoff to Builder
 * - Kill switch: `PANEL_MISSIONS=off` disables multi-agent Mission endpoints cleanly while keeping chat working
 */
import { resolveEffectiveLanguage } from '../ai/language.js';
import { extractJson } from '../utils/validate.js';
import { PanelMemory, GENERAL_PROJECT_KEY, normalizeProjectKey } from './memory.js';
import { PanelReadTools } from './tools.js';
import { PANEL_READ_TOOL_SCHEMAS } from './tool-schemas.js';
import { PanelIntake } from './intake.js';
import { MissionStore } from './missions.js';
import { PanelPlanner } from './planner.js';
import { PanelEvaluator } from './evaluator.js';
import { PanelDispatcher } from './dispatcher.js';
import { runPrePlanRecon } from './recon.js';
import { buildPanelChatSystem, fenceUntrusted } from './prompts.js';
import { redactText, redactDeep, capText } from './redact.js';

export function missionsEnabled() {
  return String(process.env.PANEL_MISSIONS || 'on').toLowerCase() !== 'off';
}

const PLAN_ACCEPTANCE_RE = /^\s*(?:yes|yeah|yep|ok(?:ay)?|sure|approved?|i agree|i accept|accept|go ahead|proceed|do it|implement(?: it)?|start now|sounds good|let['’]s do it|đồng ý|tôi đồng ý|chấp nhận|tôi chấp nhận|được|làm đi|làm theo|triển khai|bắt đầu|chốt|chọn phương án\s*(?:[1-3]|một|hai|ba))(?:$|[\s,.;:!?-])/i;
const PLAN_PROPOSAL_RE = /(?:\b(?:propos(?:e|al|ed)|recommend(?:ation|ed)?|suggest(?:ion|ed)?|approach|option|plan|upgrade|implement(?:ation)?)\b|đề xuất|phương án|gợi ý|kế hoạch|giải pháp|nâng cấp|triển khai|tôi sẽ|nên)/i;
const PLAN_REJECTION_RE = /(?:\bno\b|\bnot\b|\bdon't\b|\bdo not\b|không|chưa|đừng|khoan|đợi|hold on|wait)/i;

const DIAGNOSIS_PREFIX_RE = /^(?:why|where|what\s+(?:is|does|are)|how\s+(?:does|do|is)|which|explain|diagnose|check|inspect|tại\s+sao|vì\s+sao|ở\s+đâu|thế\s+nào|như\s+thế\s+nào|kiểm\s+tra(?:\s+giúp)?|xem(?:\s+giúp)?|giải\s+thích)(?=$|[\s,.;:!?])/iu;
const IMPERATIVE_QUESTION_EDIT_RE = /^(?:can|could|will|would|please)\s+(?:you\s+)?(?:fix|change|add|implement|build|create|modify|update|sửa|thêm|tạo|đổi)(?=$|[\s,.;:!?])/iu;
const QUICK_FIX_RE = /(?:^|[\s,.;:!?])(?:fix|bug|tweak|adjust|change|update|rename|style|css|color|dark\s*mode|light\s*mode|button|label|text|typo|padding|margin|route|endpoint|sửa(?:\s+nhanh)?|chỉnh\s+sửa|đổi|cập\s+nhật|màu(?:\s+sắc)?|nút|chữ|lỗi)(?=$|[\s,.;:!?])/iu;
const MULTI_STEP_RE = /(?:^|[\s,.;:!?])(?:plan|rebuild|rewrite\s+(?:everything|all)|multi[- ]?step|architecture|migrate|full\s+app|new\s+system|phase|from\s+scratch|upgrade(?:\s+(?:the\s+)?app)?|redesign|lập\s+kế\s+hoạch|lên\s+kế\s+hoạch|tạo\s+kế\s+hoạch|kế\s+hoạch(?:\s+nâng\s+cấp|\s+phát\s+triển)?|nâng\s+cấp|toàn\s+bộ|toàn\s+diện|hoàn\s+chỉnh|hoàn\s+thiện|chuyên\s+nghiệp|đầy\s+đủ|hệ\s+thống\s+mới|viết\s+lại(?:\s+từ\s+đầu)?|tái\s+cấu\s+trúc)(?=$|[\s,.;:!?])/iu;
const EXPLICIT_PLAN_INTENT_RE = /(?:^|[\s,.;:!?])(?:lập\s+kế\s+hoạch|tạo\s+kế\s+hoạch|lên\s+kế\s+hoạch|cho(?:\s+tôi)?\s+kế\s+hoạch|kế\s+hoạch\s+(?:nâng\s+cấp|phát\s+triển|triển\s+khai|xây\s+dựng|hoàn\s+thiện|chi\s+tiết)|create\s+(?:a\s+)?plan|make\s+(?:a\s+)?plan|build\s+(?:a\s+)?plan|upgrade\s+plan|plan\s+a\s+mission)(?=$|[\s,.;:!?])/iu;
const THEME_TOGGLE_INTENT_RE = /\b(?:toggle\s*(?:theme|dark|light|mode)|switch\s*(?:theme|mode)|dark\s*\/\s*light|light\s*\/\s*dark)\b|(?:chuyển\s*(?:giao\s+diện|chế\s+độ|theme|sáng\s*\/?\s*tối)|đổi\s*(?:theme|nền|giao\s+diện|sáng\s*\/?\s*tối)|nút\s*(?:tối\s*\/?\s*sáng|chuyển\s*(?:theme|giao\s+diện))|light\s+and\s+dark\s+mode)/iu;
const REPAIR_WORDS_RE = /\b(?:diagnose|debug|fix|repair|bug|error|broken|fail|crash|stuck)\b|(?:^|[\s,.;:!?])(?:lỗi|sửa|chẩn\s+đoán|hỏng|không\s+chạy)(?=$|[\s,.;:!?])/iu;

function isDiagnosisQuestion(msg = '') {
  const s = String(msg || '').trim();
  if (!s) return false;
  if (s.endsWith('?') && !IMPERATIVE_QUESTION_EDIT_RE.test(s)) return true;
  if (DIAGNOSIS_PREFIX_RE.test(s) && !EXPLICIT_PLAN_INTENT_RE.test(s) && !MULTI_STEP_RE.test(s) && !/(?:^|[\s,.;:!?])(?:and|then|rồi|và)\s+(?:fix|patch|apply|sửa|đổi|thêm)(?=$|[\s,.;:!?])/iu.test(s)) return true;
  return false;
}

function isQuickFixMessage(msg = '') {
  const s = String(msg || '').trim();
  if (!s || s.length > 320) return false;
  if (isDiagnosisQuestion(s)) return false;
  if (EXPLICIT_PLAN_INTENT_RE.test(s) || MULTI_STEP_RE.test(s)) return false;
  // Multi-requirement comma/bullet feature specs belong to full planning, not 1-task quick fix
  const listSeparators = (s.match(/[,;\n]/g) || []).length;
  if (listSeparators >= 2 && s.length >= 60) return false;
  return QUICK_FIX_RE.test(s);
}

function canonicalStringify(v) {
  if (!v || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonicalStringify).join(',')}]`;
  const keys = Object.keys(v).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalStringify(v[k])}`).join(',')}}`;
}

function appendEvidenceLedger(ledger, toolName, args, data) {
  if (!data || typeof data !== 'object') return;
  if (toolName === 'read_file') {
    const files = Array.isArray(data.files) ? data.files : [data];
    for (const f of files) {
      if (!f || !f.path || f.error) continue;
      const lines = f.startLine && f.endLine ? `${f.startLine}-${f.endLine}` : (f.totalLines ? `1-${Math.min(f.totalLines, 260)}` : '');
      ledger.push({
        tool: 'read_file',
        path: f.path,
        lines,
        totalLines: f.totalLines || null,
        truncated: Boolean(f.truncated),
        conclusion: `Read ${f.path}${lines ? `:${lines}` : ''}`,
      });
    }
    return;
  }
  if (toolName === 'search_code' && Array.isArray(data.matches)) {
    for (const m of data.matches.slice(0, 6)) {
      if (!m?.path) continue;
      ledger.push({
        tool: 'search_code',
        path: m.path,
        lines: String(m.line || ''),
        query: args?.query || data.query || '',
        conclusion: `Matched "${args?.query || data.query || ''}" at ${m.path}:${m.line}: ${String(m.text || '').slice(0, 100)}`,
      });
    }
    return;
  }
  if (toolName === 'find_relevant_files' && Array.isArray(data.files)) {
    for (const f of data.files.slice(0, 5)) {
      if (!f?.path) continue;
      ledger.push({
        tool: 'find_relevant_files',
        path: f.path,
        served: Boolean(f.isServed),
        query: args?.query || data.query || '',
        conclusion: `Ranked relevant file: ${f.path} (served=${Boolean(f.isServed)})`,
      });
    }
    return;
  }
  if (toolName === 'who_serves' && data.path) {
    ledger.push({
      tool: 'who_serves',
      path: data.path,
      served: Boolean(data.served),
      conclusion: `who_serves(${data.path}): served=${Boolean(data.served)}${data.servedBy?.length ? ` via ${data.servedBy.join(', ')}` : ''}`,
    });
    return;
  }
  if (toolName === 'get_preview_state') {
    ledger.push({
      tool: 'get_preview_state',
      conclusion: data.running
        ? `Preview running (status=${data.status || 'ok'}, themeChanged=${Boolean(data.themeChanged)}, themeColorChanged=${Boolean(data.themeColorChanged)})`
        : 'Preview not running',
    });
    return;
  }
  if (toolName === 'project_stats') {
    ledger.push({
      tool: 'project_stats',
      sourceHash: data.sourceHash || null,
      conclusion: `Stats: ${data.fileCount || 0} files, ${data.totalLines || 0} lines, entry=${data.served?.entryPoint || 'unknown'}`,
    });
  }
}

function buildEvidencePackFromState({
  goal = '',
  rootCauseHypothesis = '',
  evidenceLedger = [],
  recon = null,
  planTasks = [],
} = {}) {
  const targetMap = new Map();
  const addTarget = (relPath, lines = '') => {
    const clean = String(relPath || '').trim().replace(/\\/g, '/').replace(/^\/+/, '');
    if (!clean) return;
    if (!targetMap.has(clean)) {
      targetMap.set(clean, { path: clean, ...(lines ? { lines } : {}) });
    } else if (lines && !targetMap.get(clean).lines) {
      targetMap.get(clean).lines = lines;
    }
  };

  for (const e of evidenceLedger) {
    if (e?.path && ['search_code', 'read_file', 'who_serves'].includes(e.tool)) {
      addTarget(e.path, e.lines || '');
    }
  }
  if (targetMap.size === 0) {
    for (const e of evidenceLedger) {
      if (e?.path) addTarget(e.path, e.lines || '');
    }
  }
  for (const t of planTasks || []) {
    for (const tgt of (t.targets || t.spec?.targets || [])) {
      if (tgt?.path) addTarget(tgt.path, tgt.lines || '');
    }
  }
  if (targetMap.size === 0 && Array.isArray(recon?.relevantFiles)) {
    for (const rel of recon.relevantFiles.slice(0, 4)) addTarget(rel);
  }

  const targets = [...targetMap.values()].slice(0, 8);
  const evidenceRefs = evidenceLedger
    .filter((e) => e?.path)
    .slice(0, 12)
    .map((e) => `${e.path}${e.lines ? `:${e.lines}` : ''}`);
  const statsEntry = [...evidenceLedger].reverse().find((e) => e.tool === 'project_stats' && e.sourceHash);
  const sourceHash = recon?.sourceHash || statsEntry?.sourceHash || null;
  const acceptanceProbes = THEME_TOGGLE_INTENT_RE.test(goal)
    ? ['theme_toggle', 'computed_style_delta', 'static', 'runtime_preview']
    : ['static', 'unit_test', 'runtime_preview'];

  return redactDeep({
    targets,
    evidenceRefs: [...new Set(evidenceRefs)],
    rootCauseHypothesis: redactText(String(rootCauseHypothesis || '')).slice(0, 900),
    acceptanceProbes,
    sourceHash,
    servedGraph: recon?.stats?.served || null,
    knownFiles: Array.isArray(recon?.knownFiles) ? recon.knownFiles.slice(0, 400) : undefined,
    ledger: evidenceLedger.slice(-10),
  });
}

function acceptedProposalContext(messages, acceptance, language) {
  const previous = Array.isArray(messages) ? messages : [];
  const last = previous[previous.length - 1];
  if (last?.role !== 'assistant' || last.meta?.missionId) return null;
  const proposalText = String(last.content || '').trim();
  if (!proposalText || !PLAN_PROPOSAL_RE.test(proposalText)) return null;
  if (!PLAN_ACCEPTANCE_RE.test(acceptance) || PLAN_REJECTION_RE.test(acceptance) || /[?？]\s*$/.test(acceptance)) return null;

  const recent = previous.slice(-6).map((message) => ({
    role: message.role === 'assistant' ? 'assistant' : 'user',
    content: String(message.content || '').slice(0, 500),
  }));
  const userRequests = recent.filter((message) => message.role === 'user').map((message) => message.content).slice(-3);
  const latestRequest = userRequests[userRequests.length - 1] || 'the requested project changes';
  const goal = `Implement the user's request using the approach accepted in the AI Panel conversation: ${latestRequest}`.slice(0, 700);
  return {
    goal,
    brief: {
      goal,
      language,
      originalRequests: userRequests,
      acceptedProposal: proposalText.slice(0, 1800),
      recentDiscussion: recent,
      userAcceptance: acceptance.slice(0, 400),
    },
    proposal: {
      id: 'accepted-chat-proposal',
      title: 'AI Panel proposal accepted by the user',
      summary: proposalText.slice(0, 1800),
      risk: 'medium',
    },
  };
}

export class PanelService {
  constructor({ cfg = null, db = null, ai = null, projects = null, jobs = null, snapshots = null, log = null, maxToolCalls = 16 } = {}) {
    this.cfg = cfg;
    this.db = db;
    this.ai = ai;
    this.projects = projects;
    this.jobs = jobs;
    this.snapshots = snapshots;
    this.log = log;
    this.maxToolCalls = maxToolCalls;

    this.memory = new PanelMemory({ db, cfg, projects, log });
    this.tools = new PanelReadTools({ projects, jobs, db, snapshots });
    this.store = new MissionStore({ db, log });

    const boundAi = (opts) => this.callPanelAI(opts);
    this.intake = new PanelIntake({ cfg, memory: this.memory, tools: this.tools, aiComplete: boundAi, log });
    this.planner = new PanelPlanner({ aiComplete: boundAi, log });
    this.evaluator = new PanelEvaluator({ aiComplete: boundAi, log });
    this.dispatcher = new PanelDispatcher({
      store: this.store,
      planner: this.planner,
      evaluator: this.evaluator,
      memory: this.memory,
      tools: this.tools,
      jobs,
      projects,
      aiComplete: boundAi,
      log,
    });
  }

  recoverOnStartup() {
    return this.store.recoverInterrupted();
  }

  isBuilderConfigured() {
    try {
      return Boolean(this.ai && typeof this.ai.status === 'function' && this.ai.status()?.configured);
    } catch {
      return false;
    }
  }

  listAvailableModels({ projectKey = GENERAL_PROJECT_KEY } = {}) {
    const key = normalizeProjectKey(projectKey);
    const st = this.ai?.status?.() || {};
    const hub = st.hub || {};
    const connections = Array.isArray(hub.connections) ? hub.connections : [];
    const models = [];
    const seen = new Set();

    for (const c of connections) {
      if (String(c.status || '').toUpperCase() === 'INVALID') continue;
      for (const rawM of c.models || []) {
        const id = typeof rawM === 'string' ? rawM : rawM?.id;
        if (!id) continue;
        const ref = `${c.provider}:${id}`;
        if (seen.has(ref)) continue;
        seen.add(ref);
        models.push({
          ref,
          provider: c.provider,
          providerName: c.name || c.provider,
          model: id,
          verified: typeof rawM === 'object' ? Boolean(rawM.verified) : (c.status === 'VERIFIED'),
          contextWindow: typeof rawM === 'object' ? (rawM.contextWindow || null) : null,
          lastVerified: typeof rawM === 'object' ? (rawM.lastVerified || null) : null,
        });
      }
    }

    // Verified models first
    models.sort((a, b) => (b.verified ? 1 : 0) - (a.verified ? 1 : 0) || a.provider.localeCompare(b.provider));

    const ws = this.memory.getWorkspace(key);
    const globalSettings = this.memory.getGlobalSettings();
    const builderSelected = Array.isArray(hub.preferredModels) && hub.preferredModels.length
      ? hub.preferredModels
      : (hub.preferredModel ? [hub.preferredModel] : []);

    return {
      ok: true,
      configured: Boolean(st.configured),
      models,
      disabled: models.length <= 1,
      builder: {
        selected: builderSelected,
        preferredProvider: hub.preferredProvider || st.primary || '',
      },
      panel: {
        projectKey: key,
        mode: ws.modelMode || 'auto',
        ref: ws.modelRef || '',
        fallbackAuto: ws.fallbackAuto !== false,
        autonomyLevel: ws.autonomyLevel || 'ask',
        defaults: {
          mode: globalSettings.defaultModelMode,
          ref: globalSettings.defaultModelRef,
          fallbackAuto: globalSettings.fallbackAuto,
          autonomyLevel: globalSettings.autonomyLevel || 'ask',
        },
      },
    };
  }

  async probeModelRef(modelRef) {
    const want = String(modelRef || '').trim();
    if (!want || !want.includes(':')) {
      return { ok: false, error: 'Model ref must be formatted as provider:modelId' };
    }
    const [prov, ...rest] = want.split(':');
    const mid = rest.join(':');
    const hub = this.ai?.hub;
    if (!hub || typeof hub.probeModel !== 'function') {
      return { ok: true, checked: false, note: 'Hub probe unavailable in current context' };
    }
    const rawState = hub.state?.() || { connections: [] };
    const conn = (rawState.connections || []).find((c) => (c.provider === prov || c.id === prov) && c.status !== 'INVALID');
    if (!conn) return { ok: false, error: `No active connection for provider "${prov}".` };
    const result = await hub.probeModel(conn, mid);
    if (result.ok) {
      hub.markModelVerified?.(conn.id, mid, result.result);
      return { ok: true, ref: want, verified: true };
    }
    return { ok: false, ref: want, verified: false, error: redactText(result.error?.message || 'Probe failed') };
  }

  /**
   * Execute AI completion respecting Panel's independent model selector WITHOUT touching Builder Hub routing.
   */
  async callPanelAI({
    task = 'PANEL_CHAT',
    system = '',
    prompt = '',
    json = false,
    projectKey = GENERAL_PROJECT_KEY,
    modelSelection = null,
    language = 'English',
    validateJson = null,
    tools = null,
    toolChoice = null,
  } = {}) {
    if (!this.ai || typeof this.ai.complete !== 'function') {
      throw Object.assign(new Error('AI gateway unavailable.'), { code: 'AI_UNAVAILABLE' });
    }
    const key = normalizeProjectKey(projectKey);
    const ws = key ? this.memory.getWorkspace(key) : null;
    const mode = modelSelection?.mode || ws?.modelMode || 'auto';
    const ref = modelSelection?.ref !== undefined ? modelSelection.ref : (ws?.modelRef || '');
    const fallbackAuto = modelSelection?.fallbackAuto !== undefined ? modelSelection.fallbackAuto : (ws?.fallbackAuto !== false);
    const pid = key !== GENERAL_PROJECT_KEY ? key : null;

    const useExplicit = mode === 'specific' && Boolean(ref);
    const useFollowBuilder = mode === 'follow_builder';

    // Always sanitize secrets before prompts leave Panel
    const safeSystem = redactText(system);
    const safePrompt = redactText(prompt);

    const invoke = async (overrideOpts = {}) => {
      if (json && typeof this.ai.completeJson === 'function') {
        return this.ai.completeJson({
          task,
          system: safeSystem,
          prompt: safePrompt,
          projectId: pid,
          validateJson,
          ...overrideOpts,
        });
      }
      return this.ai.complete({
        task,
        system: safeSystem,
        prompt: safePrompt,
        json,
        projectId: pid,
        ...(Array.isArray(tools) && tools.length ? { tools, toolChoice } : {}),
        ...overrideOpts,
      });
    };

    try {
      const initialOpts = useExplicit
        ? { modelRef: ref, explicitModel: true }
        : useFollowBuilder
          ? { modelRef: '', explicitModel: false }
          : { modelRef: '', explicitModel: false };

      const out = await invoke(initialOpts);
      return { ...out, usedFallback: false, fallbackNotice: null };
    } catch (err) {
      if (useExplicit && fallbackAuto) {
        this.log?.warn?.('panel.model.fallback_to_auto', { ref, error: err?.message });
        try {
          const fallbackOut = await invoke({ modelRef: '', explicitModel: false });
          const actualLabel = `${fallbackOut.provider || 'auto'}:${fallbackOut.model || 'auto'}`;
          const vi = String(language || '').toLowerCase().includes('vietnam');
          const notice = vi
            ? `Model ${ref} lỗi, tạm dùng ${actualLabel}`
            : `Model ${ref} failed, temporarily using ${actualLabel}`;
          return { ...fallbackOut, usedFallback: true, fallbackFrom: ref, fallbackNotice: notice };
        } catch (err2) {
          throw err2;
        }
      }
      throw err;
    }
  }

  /**
   * Primary chat handler used by BOTH `POST /api/panel/chat` and `POST /api/ai/chat`.
   * Preserves legacy `{ ok, reply, actions, configured, source, provider, model }` contract.
   */
  async handleChat({
    message = '',
    projectKey = GENERAL_PROJECT_KEY,
    uiLocale = '',
    acceptLanguage = '',
    history = [],
    context = {},
    userRequestedCrossProject = false,
    makePlan = false,
    legacyTask = null,
    legacySystem = null,
  } = {}) {
    const cleanMsg = redactText(String(message || '').trim());
    if (!cleanMsg) {
      return { status: 400, body: { ok: false, error: 'message required' } };
    }

    const key = normalizeProjectKey(projectKey || context?.projectId || GENERAL_PROJECT_KEY);
    const ws = this.memory.getWorkspace(key);
    const profile = this.memory.getProfile();
    const effectiveLang = resolveEffectiveLanguage({
      message: cleanMsg,
      selectedLocale: uiLocale || context?.uiLocale || '',
      acceptLanguage,
      fallback: profile.language || 'English',
    });

    if (effectiveLang && effectiveLang !== 'Other' && effectiveLang !== profile.language) {
      this.memory.updateProfile({ language: effectiveLang });
    }

    const builderConfigured = this.isBuilderConfigured();
    const priorMessages = this.memory.getMessages(key, 12);
    const explicitPlanIntent = Boolean(makePlan) || (
      !cleanMsg.endsWith('?') &&
      EXPLICIT_PLAN_INTENT_RE.test(cleanMsg)
    );
    const acceptedProposal = !explicitPlanIntent && !legacyTask
      ? acceptedProposalContext(priorMessages, cleanMsg, effectiveLang)
      : null;
    let userMessagePersisted = false;

    // Lane 3: Full Plan / Accepted Proposal -> run Recon -> Create Mission -> honor autonomy
    if ((explicitPlanIntent || acceptedProposal) && missionsEnabled() && !legacyTask) {
      this.memory.appendMessage(key, { role: 'user', content: cleanMsg, meta: { language: effectiveLang } });
      userMessagePersisted = true;
      try {
        let mission = await this.createMission({
          projectKey: key,
          goal: acceptedProposal?.goal || cleanMsg,
          brief: { ...(acceptedProposal?.brief || {}), lane: 'full_plan' },
          proposal: acceptedProposal?.proposal || null,
          uiLocale: uiLocale || context?.uiLocale || '',
          acceptLanguage,
        });
        const autonomy = ws?.autonomyLevel || 'ask';
        let autoStarted = false;
        if (autonomy === 'auto' && this.dispatcher) {
          try {
            mission = await this.dispatcher.approve(mission.id, { expectedProjectKey: key, autoRun: true });
            autoStarted = true;
          } catch { /* fallback to manual start */ }
        }
        const vi = effectiveLang === 'Vietnamese';
        const stepLines = (mission.tasks || []).map((t, i) => `${i + 1}. ${t.title}`).join('\n');
        const reply = vi
          ? autoStarted
            ? `Tôi đã lập kế hoạch "${mission.title}" (${(mission.tasks || []).length} bước) và đã tự động chạy:\n${stepLines}`
            : acceptedProposal
              ? `Tôi đã chuyển phương án bạn chấp nhận thành Plan "${mission.title}" gồm ${(mission.tasks || []).length} bước:\n${stepLines}\n\nBạn có thể xem trong tab Kế hoạch hoặc bấm "▶ Bắt đầu làm ngay".`
              : `Tôi đã lập kế hoạch "${mission.title}" gồm ${(mission.tasks || []).length} bước:\n${stepLines}\n\nBạn có thể bấm "▶ Bắt đầu làm ngay" bên dưới hoặc xem trong tab Kế hoạch.`
          : autoStarted
            ? `I created the plan "${mission.title}" (${(mission.tasks || []).length} steps) and started execution automatically:\n${stepLines}`
            : acceptedProposal
              ? `I turned the approach you accepted into the Builder Plan "${mission.title}" (${(mission.tasks || []).length} steps):\n${stepLines}\n\nInspect it in the Plan tab or tap "▶ Start now".`
              : `I created the plan "${mission.title}" (${(mission.tasks || []).length} steps):\n${stepLines}\n\nTap "▶ Start now" below or inspect it in the Plan tab.`;
        const options = autoStarted ? [] : [{ label: vi ? '▶ Bắt đầu làm ngay' : '▶ Start now', value: '__START_MISSION__' }];
        const actions = [{ action: 'open_tab', value: 'plan' }];
        const planEv = (mission.events || []).find((e) => e.kind === 'plan_generated');
        const provider = planEv?.data?.provider || this.ai?.status?.()?.primary || 'builder-hub';
        const model = planEv?.data?.model || 'planner';
        const savedMsg = this.memory.appendMessage(key, {
          role: 'assistant',
          content: redactText(reply),
          provider,
          model,
          source: 'panel-planner',
          meta: {
            missionId: mission.id,
            language: effectiveLang,
            lane: 'full_plan',
            options,
            actions,
          },
        });
        const configuredNow = this.isBuilderConfigured();
        return {
          status: 200,
          body: {
            ok: true,
            reply: redactText(reply),
            lane: 'full_plan',
            mission,
            actions,
            options,
            configured: configuredNow,
            source: 'panel-planner',
            provider,
            model,
            projectKey: key,
            modelMode: ws.modelMode || 'auto',
            autonomyLevel: autonomy,
            usedFallback: false,
            fallbackNotice: null,
            toolTrace: [],
            message: savedMsg,
          },
        };
      } catch (planErr) {
        this.log?.warn?.('panel.chat.plan_fallback', { error: planErr?.message });
      }
    }

    if (!builderConfigured) {
      const vi = effectiveLang === 'Vietnamese';
      const reply = vi
        ? 'App Builder — Pi SoloHost. Chưa có AI. Mở ⚙ Cài đặt → thêm Gemini (hoặc DeepSeek/Custom) → Lưu, rồi chat lại ở panel.'
        : 'App Builder — Pi SoloHost. No AI configured. Open ⚙ Settings → add Gemini (or DeepSeek/Custom) → Save, then try the panel again.';
      return {
        status: 200,
        body: {
          ok: true,
          configured: false,
          source: 'local',
          provider: 'none',
          model: 'auto',
          reply,
          actions: [],
          projectKey: key,
        },
      };
    }

    // Persist user message to isolated workspace
    if (!userMessagePersisted) {
      this.memory.appendMessage(key, { role: 'user', content: cleanMsg, meta: { language: effectiveLang } });
    }

    // Non-blocking projectDigest refresh (returns stale/cached immediately and updates via setImmediate)
    if (key !== GENERAL_PROJECT_KEY) {
      await this.memory.refreshDigest(key, { background: true }).catch(() => {});
    }
    const freshWs = this.memory.getWorkspace(key);
    const storedHistory = this.memory.getMessages(key, 12);
    const mergedHistory = storedHistory.length > 1
      ? storedHistory.slice(0, -1)
      : (Array.isArray(history) ? history.slice(-4) : []);

    const system = legacySystem || buildPanelChatSystem({
      language: effectiveLang,
      profile,
      workspace: freshWs,
      toolsEnabled: Boolean(this.projects),
      allowMissions: missionsEnabled(),
    });

    const digestBlock = freshWs.digest?.summary
      ? `WORKSPACE DIGEST (${freshWs.digest.updatedAt || ''}${freshWs.digest.stale ? ', refreshing in background' : ''}):\n${fenceUntrusted('digest', freshWs.digest.summary, 2800)}`
      : '';
    const summaryBlock = freshWs.rollingSummary
      ? `CONVERSATION SUMMARY:\n${fenceUntrusted('summary', freshWs.rollingSummary, 2500)}`
      : '';
    const histLines = mergedHistory
      .map((h) => `${h.role || 'user'}: ${redactText(String(h.content || h.message || '')).slice(0, 600)}`)
      .filter(Boolean)
      .join('\n');

    let runningPrompt = [
      digestBlock,
      summaryBlock,
      histLines ? `RECENT MESSAGES (this workspace only):\n${histLines}` : '',
      `user: ${cleanMsg}`,
    ].filter(Boolean).join('\n\n');

    const isDiagnosis = isDiagnosisQuestion(cleanMsg);
    const isQuickFix = !legacyTask && !isDiagnosis && key !== GENERAL_PROJECT_KEY && isQuickFixMessage(cleanMsg);
    const lane = legacyTask ? 'legacy' : (isDiagnosis ? 'diagnosis' : (isQuickFix ? 'quick_fix' : 'diagnosis'));

    const taskName = legacyTask || 'PANEL_CHAT';
    let lastOut = null;
    let toolSteps = 0;
    const toolTrace = [];
    const evidenceLedger = [];
    const toolCache = new Map();
    const passTools = Boolean(this.projects) && !legacyTask ? PANEL_READ_TOOL_SCHEMAS : null;

    try {
      while (toolSteps <= this.maxToolCalls) {
        const out = await this.callPanelAI({
          task: taskName,
          system,
          prompt: runningPrompt,
          json: false,
          projectKey: key,
          language: effectiveLang,
          tools: passTools,
        });
        lastOut = out;
        const text = String(out?.text || out?.reply || out?.content || '').trim();
        const nativeCalls = Array.isArray(out?.toolCalls) && out.toolCalls.length ? out.toolCalls : null;
        const jsonCalls = !nativeCalls && text ? extractJson(text)?.toolCalls : null;
        const requestedCalls = nativeCalls || (Array.isArray(jsonCalls) && jsonCalls.length ? jsonCalls : null);

        if (!text && !requestedCalls) {
          throw Object.assign(new Error('Empty AI response'), { code: 'EMPTY_RESPONSE' });
        }

        // Execute up to 5 bounded Read Tool calls in parallel, honoring maxToolCalls & dedupe cache
        if (requestedCalls && requestedCalls.length && toolSteps < this.maxToolCalls) {
          const batch = [];
          for (const call of requestedCalls.slice(0, 5)) {
            if (toolSteps >= this.maxToolCalls) break;
            toolSteps += 1;
            const callName = String(call?.name || '').trim();
            const callArgs = call?.args && typeof call.args === 'object' ? call.args : {};
            const cacheKey = `${callName}:${canonicalStringify(callArgs)}`;
            batch.push({ callName, callArgs, cacheKey });
          }

          const results = await Promise.all(batch.map(async ({ callName, callArgs, cacheKey }) => {
            if (toolCache.has(cacheKey)) {
              const cachedData = toolCache.get(cacheKey);
              toolTrace.push({ tool: callName, ok: true, cached: true });
              return { tool: callName, ok: true, cached: true, data: cachedData };
            }
            try {
              const data = await this.tools.run(callName, callArgs, {
                boundProjectKey: key,
                allowCrossProject: Boolean(userRequestedCrossProject),
                userRequested: Boolean(userRequestedCrossProject),
              });
              toolCache.set(cacheKey, data);
              appendEvidenceLedger(evidenceLedger, callName, callArgs, data);
              toolTrace.push({ tool: callName, ok: true });
              return { tool: callName, ok: true, data };
            } catch (toolErr) {
              toolTrace.push({ tool: callName, ok: false, error: toolErr.message });
              return { tool: callName, ok: false, error: toolErr.message };
            }
          }));

          const cappedResults = capText(JSON.stringify(results, null, 2), 24000);
          runningPrompt += `\n\nREAD TOOL RESULTS${cappedResults.truncated ? ' (trimmed at 24KB; read narrower ranges if needed)' : ''}:\n${fenceUntrusted('tool_results', cappedResults.text, 24000)}\nNow answer the user concisely in ${effectiveLang} grounded strictly in verified file:line evidence (call more tools only if essential facts are still missing).`;
          continue;
        }

        let safeReply = redactText(text);
        const provider = out.provider || this.ai?.status?.()?.primary || 'builder-hub';
        const model = out.model || 'auto';

        // Lane 2: Quick Fix -> package Finding + Targets + Acceptance Probe into a 1-task Mission + Evidence Pack
        let createdMission = null;
        let options = [];
        let actions = [];
        let evidencePack = null;
        const autonomy = freshWs?.autonomyLevel || 'ask';

        if (isQuickFix && missionsEnabled() && this.jobs && this.projects && this.projects.get?.(key)) {
          try {
            if (evidenceLedger.length === 0) {
              const [relOut, statsOut] = await Promise.all([
                this.tools.run('find_relevant_files', { projectId: key, query: cleanMsg, mode: 'improve', limit: 6 }, { boundProjectKey: key }).catch(() => null),
                this.tools.run('project_stats', { projectId: key }, { boundProjectKey: key }).catch(() => null),
              ]);
              if (statsOut) appendEvidenceLedger(evidenceLedger, 'project_stats', {}, statsOut);
              if (relOut) appendEvidenceLedger(evidenceLedger, 'find_relevant_files', { query: cleanMsg }, relOut);
            }
            const reconFallback = evidenceLedger.some((e) => e.tool === 'project_stats')
              ? null
              : await runPrePlanRecon({ tools: this.tools, projects: this.projects, projectKey: key, goal: cleanMsg, evidenceLedger }).catch(() => null);
            evidencePack = buildEvidencePackFromState({
              goal: cleanMsg,
              rootCauseHypothesis: safeReply,
              evidenceLedger,
              recon: reconFallback,
            });
            const targetPaths = evidencePack.targets.map((t) => t.path).filter(Boolean);
            const scopeAllowed = targetPaths.length ? targetPaths : ['**/*'];
            const vi = effectiveLang === 'Vietnamese';
            const isRepairReq = REPAIR_WORDS_RE.test(cleanMsg);
            const quickTasks = [{
              id: 't1',
              title: (vi
                ? `${isRepairReq ? 'Sửa nhanh' : 'Cập nhật nhanh'}: ${cleanMsg}`
                : `${isRepairReq ? 'Quick fix' : 'Quick update'}: ${cleanMsg}`).slice(0, 120),
              displayGoal: cleanMsg.slice(0, 240),
              goal: `${isRepairReq ? 'Apply the targeted repair' : 'Implement the targeted update'} grounded in AI Panel evidence: ${cleanMsg}. Coordinator findings: ${safeReply.slice(0, 500)}`,
              kind: isRepairReq ? 'repair' : 'code',
              targets: evidencePack.targets,
              evidenceRefs: evidencePack.evidenceRefs,
              scope: { allowedPaths: scopeAllowed, forbiddenPaths: ['.env*', '.git/**', 'node_modules/**'] },
              dependsOn: [],
              acceptance: [
                'Modify only verified target files within scope',
                THEME_TOGGLE_INTENT_RE.test(cleanMsg)
                  ? 'Theme toggle updates computed body colors and styles cleanly with zero console errors'
                  : 'Static syntax checks, tests, and runtime preview pass with no errors',
              ],
              risk: 'low',
              estimate: { minutes: 3, complexity: 'low' },
            }];
            createdMission = await this.createMission({
              projectKey: key,
              title: cleanMsg.slice(0, 90),
              goal: cleanMsg,
              brief: {
                goal: cleanMsg,
                language: effectiveLang,
                lane: 'quick_fix',
                evidencePack,
              },
              tasks: quickTasks,
              uiLocale: uiLocale || context?.uiLocale || '',
              acceptLanguage,
            });
            const shouldAutoRun = (autonomy === 'auto' || (autonomy === 'balanced' && targetPaths.length > 0));
            if (shouldAutoRun && this.dispatcher) {
              createdMission = await this.dispatcher.approve(createdMission.id, { expectedProjectKey: key, autoRun: true });
            }
            options = shouldAutoRun ? [] : [{ label: vi ? '▶ Bắt đầu làm ngay' : '▶ Start now', value: '__START_MISSION__' }];
            actions = [{ action: 'open_tab', value: 'plan' }];
          } catch (qfErr) {
            this.log?.warn?.('panel.quick_fix.mission_skip', { error: qfErr?.message });
          }
        }

        const savedMsg = this.memory.appendMessage(key, {
          role: 'assistant',
          content: safeReply,
          provider,
          model,
          source: 'builder-hub',
          usedFallback: Boolean(out.usedFallback),
          meta: {
            fallbackNotice: out.fallbackNotice || null,
            toolSteps,
            language: effectiveLang,
            lane,
            ...(createdMission ? { missionId: createdMission.id, options, actions } : {}),
          },
        });

        return {
          status: 200,
          body: {
            ok: true,
            reply: safeReply,
            lane,
            actions,
            options,
            configured: true,
            source: 'builder-hub',
            provider,
            model,
            projectKey: key,
            modelMode: freshWs.modelMode || 'auto',
            autonomyLevel: autonomy,
            usedFallback: Boolean(out.usedFallback),
            fallbackNotice: out.fallbackNotice || null,
            toolTrace,
            evidenceLedger,
            ...(evidencePack ? { evidencePack } : {}),
            ...(createdMission ? { mission: createdMission } : {}),
            message: savedMsg,
          },
        };
      }

      // If loop exited after maxToolCalls without a final plain answer
      const fallbackReply = redactText(String(lastOut?.text || 'Inspection limit reached.'));
      return {
        status: 200,
        body: {
          ok: true,
          reply: fallbackReply,
          lane,
          actions: [],
          configured: true,
          source: 'builder-hub',
          provider: lastOut?.provider || 'builder-hub',
          model: lastOut?.model || 'auto',
          projectKey: key,
          toolTrace,
          evidenceLedger,
        },
      };
    } catch (err) {
      const safeErr = redactText(String(err?.message || err)).slice(0, 260);
      return {
        status: 502,
        body: {
          ok: false,
          configured: true,
          source: 'builder-hub',
          error: `AI unavailable: ${safeErr}`,
          reply: `AI unavailable: ${safeErr}`,
          code: err?.code || 'AI_ERROR',
          projectKey: key,
        },
      };
    }
  }

  async createMission({
    projectKey = GENERAL_PROJECT_KEY,
    title = '',
    goal = '',
    brief = {},
    proposal = null,
    intakeId = null,
    tasks = null,
    budget = {},
    uiLocale = '',
    acceptLanguage = '',
    evidenceLedger = [],
  } = {}) {
    if (!missionsEnabled()) {
      throw Object.assign(new Error('Panel missions are disabled (PANEL_MISSIONS=off).'), { code: 'MISSIONS_DISABLED' });
    }
    const key = normalizeProjectKey(projectKey);
    const ws = this.memory.getWorkspace(key);
    let resolvedBrief = brief && typeof brief === 'object' ? { ...brief } : {};
    let intakeRec = null;
    if (intakeId) {
      intakeRec = await this.intake.getIntake(intakeId);
      if (intakeRec?.brief) {
        resolvedBrief = { ...intakeRec.brief, ...resolvedBrief };
      }
    }
    if (key !== GENERAL_PROJECT_KEY && this.projects?.get) {
      const proj = this.projects.get(key);
      if (proj && typeof this.projects.readMetadata === 'function') {
        const [diag, adv] = await Promise.all([
          this.projects.readMetadata(proj, 'project-diagnosis.json', null).catch(() => null),
          this.projects.readMetadata(proj, 'builder-advisor.json', null).catch(() => null),
        ]);
        const summaryParts = [];
        if (diag?.summary) summaryParts.push(`Diagnosis: ${String(diag.summary).slice(0, 400)}`);
        if (diag?.recommendation) summaryParts.push(`Recommendation: ${String(diag.recommendation).slice(0, 300)}`);
        if (adv?.headline) summaryParts.push(`Advisor: ${String(adv.headline).slice(0, 300)}`);
        if (summaryParts.length) {
          resolvedBrief.diagnosisSummary = summaryParts.join('\n').slice(0, 900);
        }
      }
    }

    const effectiveGoal = String(goal || resolvedBrief?.goal || proposal?.summary || title || '').trim();
    if (!effectiveGoal) {
      throw Object.assign(new Error('Mission goal or brief is required.'), { code: 'BAD_INPUT' });
    }
    const language = resolveEffectiveLanguage({
      message: effectiveGoal,
      selectedLocale: uiLocale,
      acceptLanguage,
      fallback: resolvedBrief?.language || this.memory.getProfile().language || 'English',
    });

    // P9 Pre-Plan Recon: gather live source code / file inventory / served graph BEFORE planner runs
    let recon = null;
    const reuseReconBrief = resolvedBrief.reconBrief || intakeRec?.reconBrief || '';
    const reuseKnownFiles = resolvedBrief.knownFiles || intakeRec?.knownFiles || null;
    if (!Array.isArray(tasks) || !tasks.length) {
      if (reuseReconBrief && Array.isArray(reuseKnownFiles) && reuseKnownFiles.length) {
        recon = {
          projectBrief: reuseReconBrief,
          knownFiles: reuseKnownFiles,
          relevantFiles: resolvedBrief.relevantFiles || intakeRec?.relevantFiles || [],
          sourceHash: resolvedBrief.sourceHash || intakeRec?.sourceHash || null,
          stats: null,
        };
      } else if (key !== GENERAL_PROJECT_KEY && this.projects?.get?.(key)) {
        recon = await runPrePlanRecon({
          tools: this.tools,
          projects: this.projects,
          projectKey: key,
          goal: effectiveGoal,
          evidenceLedger,
        }).catch(() => null);
      }
    }

    const plan = Array.isArray(tasks) && tasks.length
      ? { title: title || effectiveGoal.slice(0, 120), tasks }
      : await this.planner.createPlan({
          brief: { ...resolvedBrief, goal: effectiveGoal },
          proposal,
          digest: ws.digest,
          reconBrief: recon?.projectBrief || '',
          knownFiles: recon?.knownFiles || null,
          evidencePack: resolvedBrief.evidencePack || null,
          language,
          maxTasks: budget?.maxTasks,
          modelSelection: { mode: ws.modelMode, ref: ws.modelRef, fallbackAuto: ws.fallbackAuto },
        });

    const mergedPack = resolvedBrief.evidencePack || buildEvidencePackFromState({
      goal: effectiveGoal,
      rootCauseHypothesis: resolvedBrief.diagnosisSummary || resolvedBrief.acceptedProposal || '',
      evidenceLedger,
      recon,
      planTasks: plan.tasks,
    });
    const briefToStore = {
      ...resolvedBrief,
      goal: effectiveGoal,
      evidencePack: mergedPack,
      ...(recon?.sourceHash ? { sourceHash: recon.sourceHash } : {}),
    };

    const mission = this.store.createMission({
      projectId: key,
      title: title || plan.title || effectiveGoal.slice(0, 120),
      goal: effectiveGoal,
      brief: briefToStore,
      language,
      panelModel: { mode: ws.modelMode || 'auto', ref: ws.modelRef || '' },
      budget,
      tasks: plan.tasks,
      status: 'awaiting_approval',
    });

    if (plan.modelUsed?.provider || plan.modelUsed?.model) {
      this.store.bumpAiCall(mission.id, 1);
      this.store.recordEvent(mission.id, null, 'plan_generated', `Plan generated using ${plan.modelUsed.provider || 'ai'}:${plan.modelUsed.model || 'auto'}`, plan.modelUsed);
    }
    this.memory.updateWorkspace(key, { uiState: { activeTab: 'plan' } });
    return redactDeep(this.store.getMission(mission.id));
  }
}

export default PanelService;
