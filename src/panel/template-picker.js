/**
 * Hybrid v1.43.0 — AI-Verified Template Picker (H6).
 *
 * Step 1 (deterministic): shortlist <= 5 candidates from selectRealTemplate().
 * Step 2 (cheap single AI JSON call): validate { templateId | null, confidence, domainMatch, mustCustomize[], reason }.
 *   - If domainMatch === false or confidence < MIN_CONFIDENCE → return templateId: null (minimal shell).
 *   - Never silently assign CRM/wrong-domain starter with originalTemplateUntouched = true.
 *   - Save decision to project metadata `templateChoice.json`.
 *   - Without AI, fall back to deterministic top candidate with an explicit notice.
 */
export const MAX_SHORTLIST = 5;
export const MIN_TEMPLATE_CONFIDENCE = 0.55;
export const TEMPLATE_CHOICE_META = 'templateChoice.json';

function compactCandidate(c) {
  return {
    id: String(c?.id || c?.templateId || c?.slug || '').trim(),
    name: String(c?.name || c?.title || c?.id || '').trim(),
    domain: String(c?.domain || c?.category || '').trim(),
    entities: Array.isArray(c?.entities) ? c.entities.slice(0, 8) : [],
    apis: Array.isArray(c?.apis) ? c.apis.slice(0, 8) : [],
    screens: Array.isArray(c?.screens) ? c.screens.slice(0, 6) : [],
    score: Number(c?.score || 0),
  };
}

export function validateTemplateChoice(raw, shortlist = [], minConfidence = MIN_TEMPLATE_CONFIDENCE) {
  const validIds = new Set((shortlist || []).map((c) => String(c.id || '').trim()).filter(Boolean));
  const rawId = raw?.templateId == null ? null : String(raw.templateId).trim() || null;
  const confidence = Number.isFinite(Number(raw?.confidence)) ? Math.max(0, Math.min(1, Number(raw.confidence))) : 0;
  const domainMatch = raw?.domainMatch === true;
  const mustCustomize = Array.isArray(raw?.mustCustomize) && raw.mustCustomize.length
    ? raw.mustCustomize.map(String).filter(Boolean).slice(0, 12)
    : ['labels', 'entities', 'api', 'seed', 'theme'];
  const reason = String(raw?.reason || '').trim();

  // Explicit mismatch or low confidence → minimal shell (never force wrong template!)
  if (!rawId || !domainMatch || confidence < minConfidence) {
    return {
      templateId: null,
      confidence,
      domainMatch: false,
      mustCustomize,
      forbidUntouched: true,
      useMinimalShell: true,
      reason: reason || (!domainMatch ? 'Domain does not match shortlisted templates.' : 'Confidence below threshold; using minimal shell.'),
      validated: true,
    };
  }

  // If AI hallucinated an ID outside the shortlist, fall back to top candidate (never an unknown ID)
  if (!validIds.has(rawId)) {
    const top = shortlist[0];
    return {
      templateId: top?.id || null,
      confidence: Math.min(confidence, 0.5),
      domainMatch: false,
      mustCustomize,
      forbidUntouched: true,
      useMinimalShell: !top?.id,
      reason: `AI returned unknown templateId "${rawId}"; fell back deterministically.`,
      validated: false,
    };
  }

  return {
    templateId: rawId,
    confidence,
    domainMatch: true,
    mustCustomize,
    forbidUntouched: true,
    useMinimalShell: false,
    reason: reason || 'AI verified domain match.',
    validated: true,
  };
}

export async function aiPickTemplate({
  idea = '',
  candidates = [],
  ai = null,
  projects = null,
  project = null,
  language = 'en',
  minConfidence = MIN_TEMPLATE_CONFIDENCE,
} = {}) {
  const shortlist = (Array.isArray(candidates) ? candidates : [])
    .map(compactCandidate)
    .filter((c) => Boolean(c.id))
    .slice(0, MAX_SHORTLIST);

  const topCand = shortlist[0] || null;
  const secondCand = shortlist[1] || null;
  const hasHighConfidenceMatch = Boolean(
    topCand
    && Number(topCand.score || 0) >= 0.78
    && (!secondCand || (Number(topCand.score || 0) - Number(secondCand.score || 0)) >= 0.15)
  );

  let choice;
  if (hasHighConfidenceMatch && shortlist.length > 0) {
    choice = {
      templateId: topCand.id,
      confidence: Math.min(0.95, Math.max(0.78, Number(topCand.score || 0.8))),
      domainMatch: true,
      mustCustomize: ['labels', 'entities', 'api', 'seed', 'theme'],
      forbidUntouched: true,
      useMinimalShell: false,
      mode: 'deterministic-high-confidence',
      reason: `High-confidence deterministic match for "${topCand.id}" (score ${Number(topCand.score || 0).toFixed(2)}).`,
      shortlist: shortlist.map((c) => c.id),
      at: new Date().toISOString(),
    };
  } else if (!ai || typeof ai.completeJson !== 'function' || shortlist.length === 0) {
    const top = shortlist[0] || null;
    choice = {
      templateId: top?.id || null,
      confidence: top ? Math.min(0.8, Math.max(0.4, Number(top.score || 0.5))) : 0,
      domainMatch: Boolean(top),
      mustCustomize: ['labels', 'entities', 'api', 'seed', 'theme'],
      forbidUntouched: Boolean(top),
      useMinimalShell: !top,
      mode: 'deterministic-fallback',
      notice: shortlist.length === 0
        ? 'No matching template found; starting from a minimal shell.'
        : 'AI unavailable; selected best deterministic match (must customize before finish).',
      reason: shortlist.length === 0 ? 'empty_shortlist' : 'no_ai_deterministic_rule',
      shortlist: shortlist.map((c) => c.id),
      at: new Date().toISOString(),
    };
  } else {
    const prompt = [
      `Pick the best starter template for this app idea (reply ONLY with JSON).`,
      `Write "reason" in language: ${language}.`,
      `Idea: ${String(idea || '').slice(0, 600)}`,
      `Shortlist (max ${MAX_SHORTLIST}):`,
      JSON.stringify(shortlist),
      `Rules:`,
      `- If NO template genuinely matches the domain (e.g., portfolio+booking must NOT pick CRM), set templateId: null and domainMatch: false.`,
      `- Return JSON: {"templateId": string|null, "confidence": 0..1, "domainMatch": boolean, "mustCustomize": ["labels","entities","api","seed","theme"], "reason": "..."}`,
    ].join('\n');

    try {
      const res = await ai.completeJson({
        task: 'TEMPLATE_SELECTION',
        system: 'You are a strict template matcher. Output ONLY valid JSON. Never force an unrelated domain template.',
        prompt,
        projectId: project?.id,
        timeoutMs: 12000,
      });
      const validated = validateTemplateChoice(res?.json, shortlist, minConfidence);
      choice = {
        ...validated,
        mode: 'ai-verified',
        provider: res?.provider || null,
        model: res?.model || null,
        shortlist: shortlist.map((c) => c.id),
        at: new Date().toISOString(),
      };
    } catch (err) {
      const top = shortlist[0] || null;
      choice = {
        templateId: top?.id || null,
        confidence: 0,
        domainMatch: false,
        mustCustomize: ['labels', 'entities', 'api', 'seed', 'theme'],
        forbidUntouched: true,
        useMinimalShell: !top,
        mode: 'deterministic-fallback',
        notice: `AI template selection failed (${String(err?.message || err).slice(0, 100)}); used deterministic rule.`,
        reason: 'ai_call_failed',
        shortlist: shortlist.map((c) => c.id),
        at: new Date().toISOString(),
      };
    }
  }

  if (projects && project && typeof projects.saveMetadata === 'function') {
    await projects.saveMetadata(project, TEMPLATE_CHOICE_META, choice).catch(() => {});
  }
  return choice;
}

export default {
  MAX_SHORTLIST,
  MIN_TEMPLATE_CONFIDENCE,
  TEMPLATE_CHOICE_META,
  validateTemplateChoice,
  aiPickTemplate,
};
