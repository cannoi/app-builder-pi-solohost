/**
 * Unified AI Panel Coordinator Service (`PanelService`).
 * - Single entry backing both `POST /api/panel/chat` and `POST /api/ai/chat`
 * - Independent Panel Model Selection (Auto | Follow Builder | provider:modelId) without mutating Builder Hub
 * - Runtime one-shot fallback to Auto with transparent localized notice
 * - Workspace-isolated persistent conversation, rolling summary, projectDigest
 * - Read Tools loop (bounded, strictly read-only, redacted)
 * - Kill switch: `PANEL_MISSIONS=off` disables multi-agent Mission endpoints cleanly while keeping chat working
 */
import { resolveEffectiveLanguage } from '../ai/language.js';
import { extractJson } from '../utils/validate.js';
import { PanelMemory, GENERAL_PROJECT_KEY, normalizeProjectKey } from './memory.js';
import { PanelReadTools } from './tools.js';
import { PanelIntake } from './intake.js';
import { MissionStore } from './missions.js';
import { PanelPlanner } from './planner.js';
import { PanelEvaluator } from './evaluator.js';
import { PanelDispatcher } from './dispatcher.js';
import { buildPanelChatSystem, fenceUntrusted } from './prompts.js';
import { redactText, redactDeep } from './redact.js';

export function missionsEnabled() {
  return String(process.env.PANEL_MISSIONS || 'on').toLowerCase() !== 'off';
}

const PLAN_ACCEPTANCE_RE = /^\s*(?:yes|yeah|yep|ok(?:ay)?|sure|approved?|i agree|i accept|accept|go ahead|proceed|do it|implement(?: it)?|start now|sounds good|let['’]s do it|đồng ý|tôi đồng ý|chấp nhận|tôi chấp nhận|được|làm đi|làm theo|triển khai|bắt đầu|chốt|chọn phương án\s*(?:[1-3]|một|hai|ba))(?:$|[\s,.;:!?-])/i;
const PLAN_PROPOSAL_RE = /(?:\b(?:propos(?:e|al|ed)|recommend(?:ation|ed)?|suggest(?:ion|ed)?|approach|option|plan|upgrade|implement(?:ation)?)\b|đề xuất|phương án|gợi ý|kế hoạch|giải pháp|nâng cấp|triển khai|tôi sẽ|nên)/i;
const PLAN_REJECTION_RE = /(?:\bno\b|\bnot\b|\bdon't\b|\bdo not\b|không|chưa|đừng|khoan|đợi|hold on|wait)/i;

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
  constructor({ cfg = null, db = null, ai = null, projects = null, jobs = null, log = null, maxToolCalls = 8 } = {}) {
    this.cfg = cfg;
    this.db = db;
    this.ai = ai;
    this.projects = projects;
    this.jobs = jobs;
    this.log = log;
    this.maxToolCalls = maxToolCalls;

    this.memory = new PanelMemory({ db, cfg, projects, log });
    this.tools = new PanelReadTools({ projects, jobs });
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
        defaults: {
          mode: globalSettings.defaultModelMode,
          ref: globalSettings.defaultModelRef,
          fallbackAuto: globalSettings.fallbackAuto,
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
      /^(lập kế hoạch|tạo kế hoạch|lên kế hoạch|create a plan|make a plan|plan a mission)\b/i.test(cleanMsg)
    );
    const acceptedProposal = !explicitPlanIntent && !legacyTask
      ? acceptedProposalContext(priorMessages, cleanMsg, effectiveLang)
      : null;
    let userMessagePersisted = false;
    if ((explicitPlanIntent || acceptedProposal) && missionsEnabled() && !legacyTask) {
      this.memory.appendMessage(key, { role: 'user', content: cleanMsg, meta: { language: effectiveLang } });
      userMessagePersisted = true;
      try {
        const mission = await this.createMission({
          projectKey: key,
          goal: acceptedProposal?.goal || cleanMsg,
          brief: acceptedProposal?.brief || {},
          proposal: acceptedProposal?.proposal || null,
          uiLocale: uiLocale || context?.uiLocale || '',
          acceptLanguage,
        });
        const vi = effectiveLang === 'Vietnamese';
        const stepLines = (mission.tasks || []).map((t, i) => `${i + 1}. ${t.title}`).join('\n');
        const reply = vi
          ? acceptedProposal
            ? `Tôi đã chuyển phương án bạn chấp nhận thành Plan "${mission.title}" gồm ${(mission.tasks || []).length} bước:\n${stepLines}\n\nBạn có thể xem trong tab Kế hoạch hoặc bấm "▶ Bắt đầu làm ngay".`
            : `Tôi đã lập kế hoạch "${mission.title}" gồm ${(mission.tasks || []).length} bước:\n${stepLines}\n\nBạn có thể bấm "▶ Bắt đầu làm ngay" bên dưới hoặc xem trong tab Kế hoạch.`
          : acceptedProposal
            ? `I turned the approach you accepted into the Builder Plan "${mission.title}" (${(mission.tasks || []).length} steps):\n${stepLines}\n\nInspect it in the Plan tab or tap "▶ Start now".`
            : `I created the plan "${mission.title}" (${(mission.tasks || []).length} steps):\n${stepLines}\n\nTap "▶ Start now" below or inspect it in the Plan tab.`;
        const options = [{ label: vi ? '▶ Bắt đầu làm ngay' : '▶ Start now', value: '__START_MISSION__' }];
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
            mission,
            actions,
            options,
            configured: configuredNow,
            source: 'panel-planner',
            provider,
            model,
            projectKey: key,
            modelMode: ws.modelMode || 'auto',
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

    // Refresh projectDigest in background/non-blocking if project workspace
    if (key !== GENERAL_PROJECT_KEY) {
      await this.memory.refreshDigest(key).catch(() => {});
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
      ? `WORKSPACE DIGEST (${freshWs.digest.updatedAt || ''}):\n${fenceUntrusted('digest', freshWs.digest.summary, 2500)}`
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

    const taskName = legacyTask || 'PANEL_CHAT';
    let lastOut = null;
    let toolSteps = 0;
    const toolTrace = [];

    try {
      while (toolSteps <= this.maxToolCalls) {
        const out = await this.callPanelAI({
          task: taskName,
          system,
          prompt: runningPrompt,
          json: false,
          projectKey: key,
          language: effectiveLang,
        });
        lastOut = out;
        const text = String(out?.text || out?.reply || out?.content || '').trim();
        if (!text) throw Object.assign(new Error('Empty AI response'), { code: 'EMPTY_RESPONSE' });

        // Check if Panel AI requested bounded Read Tools
        const maybeToolJson = extractJson(text);
        if (maybeToolJson && Array.isArray(maybeToolJson.toolCalls) && maybeToolJson.toolCalls.length && toolSteps < this.maxToolCalls) {
          const results = [];
          for (const call of maybeToolJson.toolCalls.slice(0, 3)) {
            if (toolSteps >= this.maxToolCalls) break;
            toolSteps += 1;
            try {
              const data = await this.tools.run(call.name, call.args || {}, {
                boundProjectKey: key,
                allowCrossProject: Boolean(userRequestedCrossProject),
                userRequested: Boolean(userRequestedCrossProject),
              });
              toolTrace.push({ tool: call.name, ok: true });
              results.push({ tool: call.name, ok: true, data });
            } catch (toolErr) {
              toolTrace.push({ tool: call.name, ok: false, error: toolErr.message });
              results.push({ tool: call.name, ok: false, error: toolErr.message });
            }
          }
          runningPrompt += `\n\nREAD TOOL RESULTS:\n${fenceUntrusted('tool_results', JSON.stringify(results, null, 2), 12000)}\nNow answer the user concisely in ${effectiveLang} based strictly on these facts (no further toolCalls unless strictly needed).`;
          continue;
        }

        const safeReply = redactText(text);
        const provider = out.provider || this.ai?.status?.()?.primary || 'builder-hub';
        const model = out.model || 'auto';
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
          },
        });

        return {
          status: 200,
          body: {
            ok: true,
            reply: safeReply,
            actions: [],
            configured: true,
            source: 'builder-hub',
            provider,
            model,
            projectKey: key,
            modelMode: freshWs.modelMode || 'auto',
            usedFallback: Boolean(out.usedFallback),
            fallbackNotice: out.fallbackNotice || null,
            toolTrace,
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
          actions: [],
          configured: true,
          source: 'builder-hub',
          provider: lastOut?.provider || 'builder-hub',
          model: lastOut?.model || 'auto',
          projectKey: key,
          toolTrace,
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
  } = {}) {
    if (!missionsEnabled()) {
      throw Object.assign(new Error('Panel missions are disabled (PANEL_MISSIONS=off).'), { code: 'MISSIONS_DISABLED' });
    }
    const key = normalizeProjectKey(projectKey);
    const ws = this.memory.getWorkspace(key);
    let resolvedBrief = brief && typeof brief === 'object' ? { ...brief } : {};
    if (intakeId) {
      const intakeRec = await this.intake.getIntake(intakeId);
      if (intakeRec?.brief) {
        resolvedBrief = { ...intakeRec.brief, ...resolvedBrief };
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

    const plan = Array.isArray(tasks) && tasks.length
      ? { title: title || effectiveGoal.slice(0, 120), tasks }
      : await this.planner.createPlan({
          brief: { ...resolvedBrief, goal: effectiveGoal },
          proposal,
          digest: ws.digest,
          language,
          maxTasks: budget?.maxTasks,
          modelSelection: { mode: ws.modelMode, ref: ws.modelRef, fallbackAuto: ws.fallbackAuto },
        });

    const mission = this.store.createMission({
      projectId: key,
      title: title || plan.title || effectiveGoal.slice(0, 120),
      goal: effectiveGoal,
      brief: resolvedBrief || { goal: effectiveGoal, language },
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
