/**
 * Single AI Intent Interpreter (v1.58.7, P1.2)
 *
 * Replaces keyword/regex guessing of natural-language user requests with a
 * single schema-validated AI call that works across any language (including
 * languages without a UI locale file).
 *
 * Guarantees:
 * - Zero natural-language keyword or regex fallback when AI is unavailable,
 *   returns malformed JSON, or reports low confidence.
 * - Preserves original user request verbatim alongside goal_en.
 * - AI chooses skills strictly from the provided {name, description} catalog.
 * - SHA-256 cache keyed by (request + context + schemaVersion) stored in taskState.
 * - At most 1 retry if the first response fails schema validation.
 * - Never grants tool/filesystem/network permissions (permissions enforced by code).
 */
import crypto from 'node:crypto';

export const INTENT_SCHEMA_VERSION = '1.0.0';

export const ALLOWED_INTENTS = Object.freeze([
  'create',
  'fix',
  'improve',
  'upgrade',
  'deploy',
  'question',
  'control',
]);

export const ALLOWED_CONTROLS = Object.freeze([
  'resume',
  'cancel',
  'confirm',
  'reject',
  'none',
]);

const DEFAULT_MIN_CONFIDENCE = 0.55;
const BCP47_RE = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;

export function computeIntentCacheKey({
  request = '',
  context = null,
  skills = [],
  schemaVersion = INTENT_SCHEMA_VERSION,
} = {}) {
  const ctxSummary = context && typeof context === 'object'
    ? {
      projectId: context.projectId || null,
      hasProject: Boolean(context.hasProject),
      stage: context.stage || null,
      uiLocale: context.uiLocale || null,
    }
    : { raw: String(context || '') };
  const skillNames = Array.isArray(skills)
    ? skills.map((s) => String(s?.name || '').trim()).filter(Boolean).sort()
    : [];
  const payload = JSON.stringify({
    v: schemaVersion,
    r: String(request || '').trim(),
    c: ctxSummary,
    s: skillNames,
  });
  return crypto.createHash('sha256').update(payload).digest('hex');
}

function asCleanStringArray(value, maxItems = 12, maxLen = 240) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const item of value) {
    const s = String(item ?? '').trim();
    if (!s) continue;
    out.push(s.slice(0, maxLen));
    if (out.length >= maxItems) break;
  }
  return out;
}

export function validateIntentResult(raw, { allowedSkillNames = null } = {}) {
  const errors = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, errors: ['response must be a JSON object'] };
  }
  const language = String(raw.language || '').trim();
  if (!language || !BCP47_RE.test(language)) {
    errors.push('language must be a valid BCP-47 tag (e.g. "en", "vi", "ar", "pt-BR")');
  }
  const intent = String(raw.intent || '').trim();
  if (!ALLOWED_INTENTS.includes(intent)) {
    errors.push(`intent must be one of: ${ALLOWED_INTENTS.join(', ')}`);
  }
  const control = String(raw.control ?? 'none').trim();
  if (!ALLOWED_CONTROLS.includes(control)) {
    errors.push(`control must be one of: ${ALLOWED_CONTROLS.join(', ')}`);
  }
  const goalEn = String(raw.goal_en || '').trim();
  if (!goalEn) {
    errors.push('goal_en must be a non-empty string');
  }
  const confidence = Number(raw.confidence);
  if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
    errors.push('confidence must be a number between 0 and 1');
  }
  const rawSkills = Array.isArray(raw.skills) ? raw.skills : [];
  const allowedSet = allowedSkillNames instanceof Set
    ? allowedSkillNames
    : (Array.isArray(allowedSkillNames) ? new Set(allowedSkillNames.map((n) => String(n || '').trim())) : null);
  const skills = [];
  for (const s of rawSkills) {
    const name = String(s || '').trim();
    if (!name) continue;
    if (allowedSet && !allowedSet.has(name)) {
      errors.push(`unknown skill "${name}" not in catalog`);
      continue;
    }
    if (!skills.includes(name)) skills.push(name);
  }
  if (errors.length) {
    return { ok: false, errors };
  }
  return {
    ok: true,
    value: {
      language,
      intent,
      control,
      goal_en: goalEn.slice(0, 1000),
      requirements: asCleanStringArray(raw.requirements),
      constraints: asCleanStringArray(raw.constraints),
      acceptance_criteria: asCleanStringArray(raw.acceptance_criteria),
      skills,
      risk_flags: asCleanStringArray(raw.risk_flags, 10, 80),
      confidence: Number(confidence.toFixed(4)),
      clarifying_question: raw.clarifying_question == null ? null : String(raw.clarifying_question).trim().slice(0, 400) || null,
    },
  };
}

export function buildClarificationPayload({ reason, uiLocale = 'en', originalRequest = '', errors = [] } = {}) {
  return {
    ok: false,
    needsClarification: true,
    reason,
    schemaVersion: INTENT_SCHEMA_VERSION,
    originalRequest: String(originalRequest || ''),
    uiLocale: String(uiLocale || 'en'),
    // Structured i18n keys so UI renders translated choice buttons without guessing.
    clarificationKey: reason === 'ai_unavailable'
      ? 'intent.clarify.aiUnavailable'
      : (reason === 'low_confidence' ? 'intent.clarify.lowConfidence' : 'intent.clarify.invalidResponse'),
    suggestedActions: [
      { id: 'create', labelKey: 'intent.action.create' },
      { id: 'fix', labelKey: 'intent.action.fix' },
      { id: 'improve', labelKey: 'intent.action.improve' },
      { id: 'upgrade', labelKey: 'intent.action.upgrade' },
      { id: 'deploy', labelKey: 'intent.action.deploy' },
      { id: 'question', labelKey: 'intent.action.question' },
    ],
    validationErrors: errors,
  };
}

function buildInterpreterPrompt({ request, context, skills, uiLocale, schemaErrors = null }) {
  const skillCatalog = (Array.isArray(skills) ? skills : []).map((s) => ({
    name: String(s?.name || '').trim(),
    description: String(s?.description || '').trim().slice(0, 280),
  })).filter((s) => s.name);

  const lines = [
    'Interpret the user request into STRICT JSON matching this exact schema:',
    '{',
    '  "language": "BCP-47 tag of the user message (fallback to uiLocale only if text has no letters)",',
    '  "intent": "create|fix|improve|upgrade|deploy|question|control",',
    '  "control": "resume|cancel|confirm|reject|none",',
    '  "goal_en": "concise normalized goal in English; never translate proper nouns or user UI copy",',
    '  "requirements": ["..."],',
    '  "constraints": ["..."],',
    '  "acceptance_criteria": ["..."],',
    '  "skills": ["pick ONLY exact names from skill_catalog; empty array if none apply"],',
    '  "risk_flags": ["e.g. destructive, secrets, external_network, billing"],',
    '  "confidence": 0.0,',
    '  "clarifying_question": null',
    '}',
    'Rules:',
    '- Return JSON ONLY. No markdown fences or prose outside JSON.',
    '- Understand any language, including mixed-language prompts and languages without UI locales.',
    '- Never grant permissions; only classify intent and flag risks.',
    `uiLocale: ${String(uiLocale || 'en')}`,
    `context: ${JSON.stringify(context || {})}`,
    `skill_catalog: ${JSON.stringify(skillCatalog)}`,
    `user_request: ${JSON.stringify(String(request || ''))}`,
  ];
  if (schemaErrors && schemaErrors.length) {
    lines.push(`PREVIOUS_RESPONSE_VALIDATION_ERRORS: ${JSON.stringify(schemaErrors)}. Fix and return valid JSON only.`);
  }
  return lines.join('\n');
}

const SYSTEM_PROMPT = 'You are a language-neutral software engineering intent interpreter. Output strict JSON matching the requested schema only.';

/**
 * Interpret a free-text user request with at most 1 AI call (plus 1 repair retry if schema fails).
 * Uses SHA-256 caching via taskState.intentCache when provided.
 */
export async function interpretUserIntent({
  request = '',
  context = null,
  skills = [],
  uiLocale = 'en',
  ai = null,
  taskState = null,
  minConfidence = DEFAULT_MIN_CONFIDENCE,
} = {}) {
  const originalRequest = String(request || '').trim();
  if (!originalRequest) {
    return buildClarificationPayload({ reason: 'empty_request', uiLocale, originalRequest });
  }

  const allowedSkillNames = new Set(
    (Array.isArray(skills) ? skills : []).map((s) => String(s?.name || '').trim()).filter(Boolean),
  );
  const cacheKey = computeIntentCacheKey({ request: originalRequest, context, skills });

  // Reuse cached interpretation stored in task state so resume never re-calls AI.
  const cache = taskState && typeof taskState === 'object'
    ? (taskState.intentCache && typeof taskState.intentCache === 'object' ? taskState.intentCache : (taskState.intentCache = {}))
    : null;
  if (cache && cache[cacheKey]?.value) {
    return {
      ok: true,
      cached: true,
      cacheKey,
      schemaVersion: INTENT_SCHEMA_VERSION,
      originalRequest,
      aiCalls: 0,
      result: cache[cacheKey].value,
    };
  }

  if (!ai || typeof ai.completeJson !== 'function') {
    return buildClarificationPayload({ reason: 'ai_unavailable', uiLocale, originalRequest });
  }

  let aiCalls = 0;
  let lastErrors = [];
  for (let attempt = 0; attempt < 2; attempt += 1) {
    aiCalls += 1;
    let rawJson = null;
    try {
      const resp = await ai.completeJson({
        task: 'INTENT_INTERPRETATION',
        system: SYSTEM_PROMPT,
        prompt: buildInterpreterPrompt({
          request: originalRequest,
          context,
          skills,
          uiLocale,
          schemaErrors: attempt > 0 ? lastErrors : null,
        }),
      });
      rawJson = resp?.json ?? resp;
    } catch (err) {
      return {
        ...buildClarificationPayload({
          reason: 'ai_unavailable',
          uiLocale,
          originalRequest,
          errors: [String(err?.code || err?.message || 'AI error').slice(0, 160)],
        }),
        aiCalls,
        errorCode: String(err?.code || 'AI_ERROR'),
      };
    }

    const validated = validateIntentResult(rawJson, { allowedSkillNames });
    if (validated.ok) {
      if (validated.value.confidence < minConfidence) {
        return {
          ...buildClarificationPayload({
            reason: 'low_confidence',
            uiLocale,
            originalRequest,
          }),
          aiCalls,
          cacheKey,
          partialResult: validated.value,
        };
      }
      if (cache) {
        cache[cacheKey] = {
          value: validated.value,
          savedAt: new Date().toISOString(),
          schemaVersion: INTENT_SCHEMA_VERSION,
        };
      }
      return {
        ok: true,
        cached: false,
        cacheKey,
        schemaVersion: INTENT_SCHEMA_VERSION,
        originalRequest,
        aiCalls,
        result: validated.value,
      };
    }
    lastErrors = validated.errors;
  }

  return {
    ...buildClarificationPayload({
      reason: 'invalid_response',
      uiLocale,
      originalRequest,
      errors: lastErrors,
    }),
    aiCalls,
    cacheKey,
  };
}
