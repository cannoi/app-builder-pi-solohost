import { seedModelsForProvider } from './catalog.js';

const CAPABILITY_NAMES = ['chat', 'reasoning', 'coding', 'embeddings', 'vision', 'tools', 'structured_output', 'streaming'];
const DAILY_MS = 24 * 60 * 60 * 1000;

function capField(value, source = 'name-heuristic', testedAt = null) {
  return { value, source, testedAt };
}

export function inferFamily(modelId, explicitFamily = '') {
  if (explicitFamily) return String(explicitFamily).toLowerCase();
  const id = String(modelId || '').toLowerCase();
  const slug = id.includes('/') ? id.split('/').pop() : id;
  if (/gemini/.test(slug)) return 'gemini';
  if (/claude/.test(slug)) return 'claude';
  if (/gpt-oss/.test(slug)) return 'gpt-oss';
  if (/gpt-4|gpt-5|o1|o3|o4/.test(slug)) return 'gpt';
  if (/deepseek/.test(slug)) return 'deepseek';
  if (/qwen/.test(slug)) return 'qwen';
  if (/llama/.test(slug)) return 'llama';
  if (/mistral|mixtral|codestral/.test(slug)) return 'mistral';
  if (/gemma/.test(slug)) return 'gemma';
  if (/grok/.test(slug)) return 'grok';
  if (/glm/.test(slug)) return 'glm';
  if (/command/.test(slug)) return 'command';
  return slug.split(/[:\-_]/)[0] || 'unknown';
}

const NON_CHAT_MODEL_RE = /(?:^|[\/\-_:.])(embed(?:ding|qa|dings)?|nemoretriever|nvclip|rerank(?:er)?|moderation|gliner\d*|pii|detector|calibration|safety-guard|nemoguard|guard(?:rail)?|safeguard|riva-translate|translate|starcoder\d*|fim|code-fim|tts|transcri\w*|whisper|audio|speech|voice|lyria|music|ocr|voxtral|orpheus|parse-v\d*|vibe-cli|tiny-aya|aya-vision|robotics|computer-use|antigravity|nano-banana|imagen|veo|sora|video|image-gen(?:eration)?|flash-image|pro-image|lite-image|agnes-image|agnes-sys1|batch|tee)(?:$|[\/\-_:.0-9])/i;

export function isChatCapableModelId(modelId) {
  const clean = String(modelId || '').replace(/^models\//, '').trim();
  if (!clean) return false;
  if (/:(?:batch|tee|free-audio|image)$/i.test(clean)) return false;
  if (NON_CHAT_MODEL_RE.test(clean)) return false;
  if (/-image(?:-preview)?$/i.test(clean)) return false;
  if (/embed|moderation|image-generation|tts|transcri|audio|rerank|mistral-ocr|voxtral|orpheus|vibe-cli|safeguard|parse-v/i.test(clean)) return false;
  return true;
}

const NON_TOOL_CALLING_RE = /(?:^|[\/\-_:.])(o1-mini|o1-preview|gpt-3\.5-turbo-instruct|text-davinci|gemini-1\.0|gemini-pro-vision|gemma-2(?:b|9b|27b)?|gemma-3-(?:1b|4b|12b|27b)|gemma-4-(?:e2b|e4b|12b)|deepseek-r1(?:-distill)?|deepseek-reasoner|qwen-?1\.5|llama-?2|llama-3-8b(?:-instruct)?|llama-3\.2-(?:1b|3b)|codellama|mixtral-8x7b-instruct|phi-?2|phi-?3|phi-?4-mini|tinyllama|koboldcpp|realtime|ocr|voxtral|orpheus|vibe-cli|parse-v\d*|tiny-aya|aya-vision|command-light|command-r7b|command-a-vision|command-a-reasoning|command-r-plus-08-2024-reasoning|north-mini-code|allam-2-7b|gpt-oss-safeguard|agnes-image|agnes-sys1|debug-|abliterated|lunaris|stheno|lumimaid|magnum)(?:$|[\/\-_:.])/i;
const TOOL_CALLING_FAMILY_RE = /(?:^|[\/\-_:.])(gemini-(?:1\.5|2|2\.5|3|4|helium|argon|carbon|hydrogen|neon)|gpt-(?:4|4o|4\.1|4\.5|5|oss(?!-safeguard))|o1(?!-mini|-preview)|o3|o4|claude-(?:3|3\.5|3\.7|4)|sonnet|opus|haiku|deepseek-(?:chat|v3|v4)|qwen(?:2\.5|3|4|-plus|-max|-coder|-turbo)|llama-(?:3\.1|3\.2|3\.3|4)|mistral-(?:large|medium|small|nemo|code)(?!-ocr|-vibe)|codestral|devstral|ministral|grok-(?:2|3|4)|command-(?:r(?!7b|-plus-08-2024-reasoning)|a(?!-reasoning|-vision))|glm-4|kimi|moonshot)(?:$|[\/\-_:.a-z0-9])/i;
const LAST_RESORT_TOOL_MODEL_RE = /(?:^|[\/\-_:.])(command-a-reasoning|command-r-plus-08-2024-reasoning|flash-lite(?:-latest|-preview)?|lite|nano|koboldcpp)(?:$|[\/\-_:.])/i;
const LIGHT_MODEL_RE = /(?:^|[\/\-_:.])(flash-lite(?:-latest|-preview)?|lite|nano|mini|tiny|micro|inkling|1b|1\.5b|2b|3b|4b|7b|8b|9b|12b|13b|14b|koboldcpp|allam-2-7b|command-r7b|north-mini-code)(?:$|[\/\-_:.])/i;
const NO_NATIVE_TOOLS_PROVIDER_RE = /^(?:pollinations(?:-ai)?)$/i;

export function isLightModelId(modelId) {
  return LIGHT_MODEL_RE.test(String(modelId || '').replace(/^models\//, '').trim());
}

export function isLastResortToolModelId(modelId) {
  return LAST_RESORT_TOOL_MODEL_RE.test(String(modelId || '').replace(/^models\//, '').trim());
}

/**
 * Determine whether a model supports native function/tool calling.
 * Precedence: probed === false/true > API metadata > catalog metadata > provider exclusion > known model-family heuristic.
 * Explicit `false` always disqualifies the model so codegen never uses non-tool-calling models.
 */
export function isToolCallingModelId(modelId, { rawMeta = null, catalogModel = null, probed = null, provider = '' } = {}) {
  const clean = String(modelId || '').replace(/^models\//, '').trim();
  const prov = String(provider || catalogModel?.provider || '').toLowerCase();
  if (!clean || !isChatCapableModelId(clean)) return false;
  if (NON_TOOL_CALLING_RE.test(clean)) return false;
  if (probed && typeof probed.tools === 'boolean') return probed.tools;
  if (rawMeta && typeof rawMeta === 'object') {
    if (rawMeta.supports_tools === false || rawMeta.tools === false) return false;
    if (rawMeta.supports_tools === true || rawMeta.supported_parameters?.includes?.('tools') || rawMeta.supported_parameters?.includes?.('tool_choice')) return true;
  }
  if (catalogModel && typeof catalogModel.tools === 'boolean') return catalogModel.tools;
  // Providers like Pollinations do not reliably expose native function calling unless explicitly verified.
  if (prov && NO_NATIVE_TOOLS_PROVIDER_RE.test(prov)) return false;
  // Pollinations-hosted DeepSeek aliases do not support native tool loops reliably.
  // Pollinations-hosted DeepSeek aliases (provider id may be pollinations or pollinations-ai)
  if (/^pollinations(?:-ai)?$/i.test(prov) && /deepseek/i.test(clean)) return false;
  if (clean.toLowerCase() === 'auto') return true;
  if (TOOL_CALLING_FAMILY_RE.test(clean)) return true;
  return false;
}

export function modelSupportsTools(model, { provider = '' } = {}) {
  if (!model) return false;
  if (typeof model === 'string') return isToolCallingModelId(model, { provider });
  const id = String(model.id || model.model || '').replace(/^models\//, '').trim();
  const prov = String(provider || model.provider || '').toLowerCase();
  if (prov && NO_NATIVE_TOOLS_PROVIDER_RE.test(prov) && model.probedCapabilities?.tools !== true) {
    return false;
  }
  const cap = model.capabilities?.tools;
  const val = cap && typeof cap === 'object' ? cap.value : cap;
  if (val === true) return isChatCapableModelId(id) && !(prov && NO_NATIVE_TOOLS_PROVIDER_RE.test(prov) && cap?.source !== 'probed');
  if (val === false) return false;
  if (model.probedCapabilities && typeof model.probedCapabilities.tools === 'boolean') {
    return model.probedCapabilities.tools && isChatCapableModelId(id);
  }
  return isToolCallingModelId(id, { rawMeta: model.raw || null, catalogModel: model, provider: prov });
}

export function buildCapabilities({ modelId = '', rawMeta = null, catalogModel = null, probed = null, now = new Date().toISOString() } = {}) {
  const n = String(modelId || '').toLowerCase();
  const text = JSON.stringify(rawMeta || '').toLowerCase();
  const chatOk = isChatCapableModelId(modelId);
  const caps = {
    chat: capField(chatOk, 'name-heuristic', null),
    reasoning: capField(chatOk && /reason|think|r1|o1|o3|o4|pro|opus|sonnet|deepseek-v4/.test(n) ? true : 'unknown', 'name-heuristic', null),
    coding: capField(chatOk && /code|coder|gpt|claude|gemini|deepseek|qwen|llama|mistral|grok|sonnet/.test(n) ? true : 'unknown', 'name-heuristic', null),
    embeddings: capField(/embed|bge|e5-|nomic|nvclip/.test(n) ? true : false, 'name-heuristic', null),
    vision: capField(chatOk && (/vision|vl|gpt-4o|gemini|claude|grok/.test(n) || /image/.test(text)) ? true : 'unknown', 'name-heuristic', null),
    tools: capField(
      /tool|function/.test(text) || isToolCallingModelId(modelId, { rawMeta, catalogModel, probed }) ? true : (NON_TOOL_CALLING_RE.test(n) ? false : 'unknown'),
      probed && typeof probed.tools === 'boolean' ? 'probed' : 'name-heuristic',
      probed?.testedAt || null,
    ),
    structured_output: capField(/json/.test(text) ? true : 'unknown', 'name-heuristic', null),
    streaming: capField('unknown', 'name-heuristic', null),
  };

  if (catalogModel) {
    if (catalogModel.type === 'chat' || catalogModel.type === 'text') caps.chat = capField(true, 'catalog', null);
    if (catalogModel.type === 'embedding' || catalogModel.type === 'embeddings') caps.embeddings = capField(true, 'catalog', null);
    if (typeof catalogModel.vision === 'boolean') caps.vision = capField(catalogModel.vision, 'catalog', null);
  }
  if (rawMeta && typeof rawMeta === 'object') {
    if (rawMeta.supports_tools === true || rawMeta.supported_parameters?.includes?.('tools')) caps.tools = capField(true, 'api', null);
    if (rawMeta.supports_vision === true) caps.vision = capField(true, 'api', null);
    if (rawMeta.supported_parameters?.includes?.('response_format') || rawMeta.supported_parameters?.includes?.('structured_outputs')) {
      caps.structured_output = capField(true, 'api', null);
    }
    if (rawMeta.supports_streaming === true) caps.streaming = capField(true, 'api', null);
  }
  if (probed && typeof probed === 'object') {
    for (const k of CAPABILITY_NAMES) {
      if (k in probed && typeof probed[k] === 'boolean') {
        caps[k] = capField(probed[k], 'probed', probed.testedAt || now);
      }
    }
  }
  return caps;
}

/**
 * Merge live discover() results with catalog seed metadata.
 * Live discover() always wins on availability/contextWindow; catalog only fills prior knowledge.
 */
export function mergeModelsWithSeed(providerId, discovered = [], existing = []) {
  const seed = seedModelsForProvider(providerId);
  const seedMap = new Map(seed.map((m) => [String(m.id || '').toLowerCase(), m]));
  const prevMap = new Map((existing || []).map((m) => [String(m.id || '').toLowerCase(), m]));
  const out = [];
  const seen = new Set();

  for (const m of discovered || []) {
    const id = String(typeof m === 'string' ? m : (m.id || m.name || '')).replace(/^models\//, '').trim();
    if (!id) continue;
    const key = id.toLowerCase();
    seen.add(key);
    const seedMatch = seedMap.get(key) || null;
    const prev = prevMap.get(key) || null;
    const ctx = Number((typeof m === 'object' ? (m.contextWindow || m.context_length || m.inputTokenLimit) : 0) || seedMatch?.contextWindow || prev?.contextWindow || 0) || null;
    const rawMeta = typeof m === 'object' ? m.raw || m : null;
    const isManual = prev?.manual === true || prev?.source === 'manual';
    out.push({
      id,
      displayName: (isManual && prev?.displayName) ? prev.displayName : ((typeof m === 'object' ? m.displayName : null) || seedMatch?.name || prev?.displayName || id),
      family: inferFamily(id, seedMatch?.family || prev?.family),
      type: seedMatch?.type || prev?.type || 'chat',
      available: true,
      verified: prev?.verified === true || (typeof m === 'object' && m.verified === true),
      contextWindow: ctx,
      capabilities: buildCapabilities({ modelId: id, rawMeta, catalogModel: seedMatch, probed: prev?.probedCapabilities || null }),
      probedCapabilities: prev?.probedCapabilities || null,
      lastVerified: prev?.lastVerified || null,
      manual: isManual || undefined,
      source: isManual ? 'manual' : (seedMatch ? 'api+catalog' : 'api'),
      deprecated: false,
    });
  }

  // Flag previously verified models that vanished from a fresh live discover() response,
  // and always preserve user-added / manually edited models.
  const deprecatedIds = [];
  for (const prev of existing || []) {
    const key = String(prev?.id || '').toLowerCase();
    if (!key || seen.has(key)) continue;
    if (prev.manual === true || prev.source === 'manual') {
      seen.add(key);
      out.push({ ...prev, available: true, deprecated: false, manual: true, source: 'manual' });
      continue;
    }
    if (discovered.length > 0 && prev.verified === true) {
      deprecatedIds.push(prev.id);
      out.push({ ...prev, available: false, deprecated: true, deprecatedAt: new Date().toISOString() });
    }
  }
  return { models: out, deprecatedIds };
}

/**
 * Bounded capability probe (max 3 tiny calls, cached for 24h).
 * Tests basic chat, JSON structured output, and optional tool calling.
 */
export async function probeModelCapabilities(adapter, modelId, { cached = null, now = Date.now(), maxCalls = 3 } = {}) {
  if (cached?.testedAt && (now - Date.parse(cached.testedAt)) < DAILY_MS) {
    return { ...cached, fromCache: true };
  }
  let calls = 0;
  const testedAt = new Date(now).toISOString();
  const result = { chat: null, structured_output: null, tools: null, testedAt, calls: 0 };

  if (calls < maxCalls) {
    calls += 1;
    try {
      const r = await adapter.complete({ prompt: 'OK', system: 'Reply OK', json: false, model: modelId, timeoutMs: 12000 });
      result.chat = Boolean(r?.text);
    } catch {
      result.chat = false;
    }
  }
  if (result.chat && calls < maxCalls) {
    calls += 1;
    try {
      const r = await adapter.complete({ prompt: 'Return {"ok":true}', system: 'JSON only', json: true, model: modelId, timeoutMs: 12000 });
      const parsed = JSON.parse(String(r?.text || '').replace(/```(?:json)?|```/g, '').trim());
      result.structured_output = Boolean(parsed && typeof parsed === 'object');
    } catch {
      result.structured_output = false;
    }
  }
  if (result.chat && calls < maxCalls) {
    calls += 1;
    try {
      const r = await adapter.complete({
        prompt: 'Call ping tool',
        system: 'Use the ping tool.',
        json: false,
        model: modelId,
        tools: [{ name: 'ping', description: 'Return ok', parameters: { type: 'object', properties: {} } }],
        toolChoice: 'auto',
        requireTools: true,
        timeoutMs: 12000,
      });
      result.tools = Boolean(Array.isArray(r?.toolCalls) && r.toolCalls.length > 0);
    } catch {
      result.tools = false;
    }
  }
  result.calls = calls;
  return result;
}
