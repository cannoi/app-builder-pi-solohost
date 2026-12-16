/**
 * v1.25 — separate the TECHNICAL BRIEF from the conversation.
 *
 * Conversation noise (Coordinator greetings, "Agreed direction (coordinator summary):", the meta prefix
 * "Implement the user's request using the approach accepted in the AI Panel conversation:") must never reach
 * `mission.goal`, `project.idea`, `selectRealTemplate()` or `codePrompt()`: words like "AI" and "Panel" in that
 * noise used to pull unrelated apps onto the `std-ai-agents` template.
 */

const META_PREFIX_RES = [
  /implement the user'?s request using the approach accepted in the ai panel conversation\s*:?/gi,
  /agreed direction\s*\(coordinator summary\)\s*:?/gi,
  /agreed direction\s*:?/gi,
  /(?:^|\n)\s*(?:coordinator|ai panel|panel)\s*(?:summary|says|note)\s*:?/gi,
  /(?:^|\n)\s*(?:approved plan|accepted proposal|user acceptance)\s*:?/gi,
];

const GREETING_LINE_RES = [
  /^\s*(?:hi|hello|hey|dear)\b[^\n]{0,80}$/i,
  /^\s*(?:xin chào|chào bạn|chào)\b[^\n]{0,80}$/i,
  /^\s*(?:i['’]?m|i am|this is)\s+(?:the\s+)?(?:ai\s+panel|coordinator|your\s+(?:ai\s+)?(?:assistant|coordinator))[^\n]*$/i,
  /^\s*(?:tôi là|mình là)\s+[^\n]*(?:coordinator|điều phối|trợ lý)[^\n]*$/i,
  /^\s*(?:great|sure|ok(?:ay)?|got it|understood|thanks|thank you|cảm ơn|được rồi|tuyệt vời)[!.,\s][^\n]{0,60}$/i,
  /^\s*(?:would you like|do you want|shall i|can i proceed|bạn có muốn|bạn muốn)[^\n]*\?\s*$/i,
  /^\s*(?:let me know|feel free|hãy cho (?:tôi|mình) biết)[^\n]*$/i,
];

const EVIDENCE_BLOCK_RE = /PANEL EVIDENCE PACK[\s\S]*?(?:<<<END_UNTRUSTED_DATA>>>|$)|<<<UNTRUSTED_DATA[\s\S]*?<<<END_UNTRUSTED_DATA>>>/gi;

export function stripMetaPrefix(text) {
  let out = String(text ?? '').replace(EVIDENCE_BLOCK_RE, ' ');
  for (const re of META_PREFIX_RES) out = out.replace(re, '\n');
  return out;
}

/** Remove Coordinator pleasantries, meta prefixes and evidence blocks; keep requirements. */
export function cleanBriefText(text, { maxLen = 3500 } = {}) {
  const lines = stripMetaPrefix(text).split(/\r?\n/);
  const kept = [];
  for (const raw of lines) {
    const line = raw.replace(/\s+$/g, '');
    if (!line.trim()) { if (kept.length && kept[kept.length - 1] !== '') kept.push(''); continue; }
    if (GREETING_LINE_RES.some((re) => re.test(line))) continue;
    kept.push(line);
  }
  return kept.join('\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, maxLen);
}

const DOMAINS = [
  ['commerce-fnb', /tr[àa] s[ữu]a|milk\s*tea|boba|bubble tea|cafe|c[àa] ph[êe]|coffee|f&b|nh[àa] h[àa]ng|restaurant|th[ựu]c [đd][ơo]n|topping|menu/i],
  ['commerce-pos', /\bpos\b|b[áa]n h[àa]ng|point of sale|cashier|thu ng[âa]n|s[ảa]n ph[ẩa]m|inventory|t[ồo]n kho|[đd][ơo]n h[àa]ng|orders?\b|cart|gi[ỏo] h[àa]ng|shop|store|c[ửu]a h[àa]ng/i],
  ['booking', /booking|appointment|reservation|[đd][ặa]t l[ịi]ch|l[ịi]ch h[ẹe]n|salon|spa|clinic|ph[òo]ng kh[áa]m/i],
  ['productivity', /\btodo\b|task|kanban|note|ghi ch[úu]|nh[ắa]c vi[ệe]c|c[ôo]ng vi[ệe]c/i],
  ['finance', /expense|budget|invoice|chi ti[êe]u|h[óo]a [đd][ơo]n|k[ếe] to[áa]n|thu chi/i],
  ['education', /quiz|flashcard|course|h[ọo]c|b[àa]i gi[ảa]ng/i],
  ['health', /fitness|workout|calo|s[ứu]c kh[ỏo]e|health/i],
  ['games', /\bgame\b|tr[òo] ch[ơo]i|puzzle|leaderboard/i],
];

export function detectBriefDomain(text) {
  const s = String(text || '');
  for (const [id, re] of DOMAINS) if (re.test(s)) return id;
  return 'general';
}

/** True only when the user explicitly asks for an AI agent/chatbot/LLM product (not merely mentions "AI Panel"). */
export function hasExplicitAiAppIntent(text) {
  const s = stripMetaPrefix(text);
  return /\b(?:ai\s+(?:agent|assistant|chatbot|chat\s*bot|app)|chatbot|chat\s*bot|llm|rag|agents?)\b|tr[ợo] l[ýy] ai|tr[íi] tu[ệe] nh[âa]n t[ạa]o\s+(?:agent|chatbot)/i.test(s);
}

/**
 * Detect the primary interaction archetype so playable 2D/canvas games and POS checkout apps
 * are never trapped inside a generic CRUD admin shell.
 */
export function detectBriefArchetype(text) {
  const s = stripMetaPrefix(text);
  const isPlayableGame = /(?:b[ắa]n\s*s[úu]ng|shooter|2d\s*game|game\s*2d|top-down|side-scroller|arcade|platformer|snake|r[ắa]n\s*s[ăa]n\s*m[ồo]i|tetris|flappy|canvas\s*game|space\s*invader|galaxy|b[ắa]n\s*qu[áa]i|đua\s*xe|racing\s*game|mini\s*game)/i.test(s);
  const isLeaderboardOnly = /(?:leaderboard\s*only|only\s*leaderboard|ch[ỉi]\s*b[ảa]ng\s*x[ếe]p\s*h[ạa]ng|score\s*tracker\s*only)/i.test(s);
  if (isPlayableGame && !isLeaderboardOnly) return 'canvas-game';
  if (/\b(?:pos|point\s+of\s+sale|checkout|cashier)\b|gi[ỏo]\s*h[àa]ng|thu\s*ng[âa]n|t[íi]nh\s*ti[ềe]n\s*th[ừu]a|b[áa]n\s*h[àa]ng\s*t[ạa]i\s*qu[ầa]y/i.test(s)) {
    return 'pos-register';
  }
  if (hasExplicitAiAppIntent(s)) return 'chat-ai';
  return 'crud-admin';
}


/**
 * Structured brief extracted from the discovery conversation. Only USER-stated requirements plus the
 * cleaned coordinator bullets (features/screens/data) survive; chit-chat is dropped.
 */
export function extractStructuredBrief({ messages = [], confirmMsg = '', language = '' } = {}) {
  const rows = Array.isArray(messages) ? messages : [];
  const userLines = rows.filter((m) => m?.role === 'user').map((m) => cleanBriefText(m.content, { maxLen: 1200 })).filter(Boolean).slice(-6);
  const lastAi = [...rows].reverse().find((m) => m?.role === 'assistant' && String(m.content || '').trim().length > 40);
  const aiClean = lastAi ? cleanBriefText(lastAi.content, { maxLen: 1500 }) : '';
  const bulletRe = /^\s*(?:[-*•]|\d+[.)])\s+(.{6,200})$/;
  const features = [...new Set((aiClean.split('\n').map((l) => l.match(bulletRe)?.[1]).filter(Boolean)))].slice(0, 16);
  const goalParts = [...userLines];
  if (features.length) goalParts.push(`Core features and screens:\n${features.map((f) => `- ${f}`).join('\n')}`);
  const goal = (goalParts.join('\n').trim() || cleanBriefText(confirmMsg)).slice(0, 3500);
  const domainText = `${userLines.join(' ')} ${features.join(' ')}`;
  return { goal, domain: detectBriefDomain(domainText), archetype: detectBriefArchetype(domainText), coreFeatures: features, uiLanguage: language || null };
}
