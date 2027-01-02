import { matchTemplates, getTemplateById, readTemplateCatalog } from './library.js';
import { QUALITY_THRESHOLDS } from '../quality/contract.js';
import { cleanBriefText, hasExplicitAiAppIntent, detectBriefDomain, detectBriefArchetype } from '../panel/brief.js';

const DEMO_IDS = new Set(['hello-ai-app', 'sandbox-benchmark', 'demo', 'demo-app', 'sample-app']);

/**
 * Verify Domain Pack has recorded QA evidence meeting Quality Contract thresholds.
 */
export function isQaQualifiedTemplate(t) {
  if (!t || !t.instantiable) return false;
  if (!t.qa || typeof t.qa !== 'object') return false;
  const backendScore = Number(t.qa.backendScore ?? -1);
  if (backendScore < QUALITY_THRESHOLDS.BACKEND_MIN) return false;
  if (t.qa.visualScore !== null && t.qa.visualScore !== undefined) {
    return Number(t.qa.visualScore) >= QUALITY_THRESHOLDS.VISUAL_MIN;
  }
  const lintScore = Number(t.qa.designLintScore ?? -1);
  return lintScore >= QUALITY_THRESHOLDS.VISUAL_MIN;
}

/**
 * Match a Product Blueprint's industry/domainPackId against verified templates/domains/*.
 * Returns fallbackToCore=true when no QA-passing Domain Pack matches.
 */
const BRIEF_DOMAIN_TO_PACK = {
  'commerce-fnb': ['domain-commerce-fnb', 'domain-commerce'],
  'commerce-pos': ['domain-commerce'],
  booking: ['domain-booking', 'domain-clinic', 'domain-restaurant'],
  productivity: ['domain-productivity', 'domain-tasks'],
  finance: ['domain-finance'],
  education: ['domain-education'],
  health: ['domain-health', 'domain-clinic'],
  games: ['domain-games'],
  'media-gallery': ['domain-gallery-upload'],
};

export async function selectDomainPackForBlueprint(templatesDir, blueprint = {}, { idea = '', excludeIds = [] } = {}) {
  const combinedBrief = `${idea || ''} ${blueprint?.summary || ''} ${blueprint?.industry || ''}`.trim();
  const ideaArchetype = detectBriefArchetype(combinedBrief);
  const catalog = await readTemplateCatalog(templatesDir);
  const excluded = new Set((Array.isArray(excludeIds) ? excludeIds : []).map((x) => String(x).toLowerCase()));

  if (ideaArchetype === 'canvas-game') {
    const arcade = catalog.find((t) => t.domainPack && !excluded.has(String(t.id).toLowerCase()) && String(t.id).toLowerCase() === 'domain-games-arcade' && isQaQualifiedTemplate(t));
    if (arcade) {
      return {
        templateId: arcade.id,
        template: arcade,
        qaQualified: true,
        fallbackToCore: false,
        archetype: ideaArchetype,
        reason: `Verified arcade domain pack «${arcade.id}» passed QA (backend ${arcade.qa.backendScore}/100).`,
      };
    }
    return {
      templateId: null,
      template: null,
      qaQualified: false,
      fallbackToCore: false,
      archetype: ideaArchetype,
      reason: 'Archetype "canvas-game" requires a custom playable canvas/game-loop build rather than a CRUD domain pack.',
    };
  }

  const industry = String(blueprint?.industry || '').toLowerCase();
  const detectedDomain = detectBriefDomain(combinedBrief);
  const mappedPacks = BRIEF_DOMAIN_TO_PACK[detectedDomain] || [];
  const candidatePackIds = [
    String(blueprint?.domainPackId || '').toLowerCase(),
    industry ? `domain-${industry}` : '',
    ...mappedPacks,
  ].filter(Boolean);

  let match = null;
  for (const candId of candidatePackIds) {
    const found = catalog.find(
      (t) => t.domainPack
        && !excluded.has(String(t.id).toLowerCase())
        && (String(t.id).toLowerCase() === candId || (industry && String(t.domain || '').toLowerCase() === industry)),
    );
    if (found && isQaQualifiedTemplate(found)) {
      match = found;
      break;
    }
    if (!match && found) match = found;
  }

  if (match && isQaQualifiedTemplate(match)) {
    return {
      templateId: match.id,
      template: match,
      qaQualified: true,
      fallbackToCore: false,
      archetype: match.archetype || ideaArchetype,
      reason: `Verified domain pack «${match.id}» passed QA (backend ${match.qa.backendScore}/100).`,
    };
  }
  return {
    templateId: null,
    template: null,
    qaQualified: false,
    fallbackToCore: true,
    archetype: ideaArchetype,
    reason: match
      ? `Domain pack «${match.id}» failed QA gate — falling back to _core scaffold.`
      : `No QA-verified domain pack for "${industry || detectedDomain || 'custom'}" — using _core scaffold.`,
  };
}

export async function selectFallbackBootstrapTemplate(templatesDir, { excludeIds = [], idea = '', blueprint = null } = {}) {
  const dp = await selectDomainPackForBlueprint(templatesDir, blueprint || {}, { idea, excludeIds });
  if (dp.templateId && dp.qaQualified) {
    return { templateId: dp.templateId, template: dp.template, fallbackToCore: false, reason: dp.reason };
  }
  const catalog = await readTemplateCatalog(templatesDir);
  const excluded = new Set((Array.isArray(excludeIds) ? excludeIds : []).map((x) => String(x).toLowerCase()));
  const coreTpl = catalog.find((t) => String(t.id).toLowerCase() === '_core' && !excluded.has('_core'));
  return {
    templateId: coreTpl ? coreTpl.id : '_core',
    template: coreTpl || null,
    fallbackToCore: true,
    reason: dp.reason || 'Falling back cleanly to templates/_core scaffold.',
  };
}

export function isDemoTemplate(t) {
  if (!t) return true;
  const id = String(t.id || '').toLowerCase();
  if (DEMO_IDS.has(id)) return true;
  if (t.demo === true) return true;
  if (String(t.kind) === 'reference') return true;
  if (t.internalOnly === true) return true;
  const tags = (t.tags || []).map((x) => String(x).toLowerCase());
  if (tags.includes('demo') || tags.includes('sandbox-only')) return true;
  return false;
}

export function isRealTemplate(t) {
  if (!t || !t.instantiable) return false;
  if (isDemoTemplate(t)) return false;
  if (t.thinOverlay || t.fetch) return true;
  if (t.standardSoloHost || String(t.id).startsWith('std-')) return true;
  if (t.completeSoloHostApp || t.piNetworkOptimized || t.qualityBaseline) return true;
  return t.kind === 'source' && t.instantiable;
}

export async function isNetworkAvailable({ timeoutMs = 3500 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch('https://api.github.com', {
      method: 'HEAD',
      signal: controller.signal,
      headers: { 'User-Agent': 'AppBuilder-SoloHost/1.8.41' },
    });
    return res.status > 0;
  } catch {
    try {
      const res = await fetch('https://codeload.github.com', {
        method: 'HEAD',
        signal: controller.signal,
        headers: { 'User-Agent': 'AppBuilder-SoloHost/1.8.41' },
      });
      return res.status > 0;
    } catch {
      return false;
    }
  } finally {
    clearTimeout(timer);
  }
}

export async function selectRealTemplate(templatesDir, idea, {
  preferredId = null,
  limit = 12,
  requireNetworkForThin = true,
  blueprint = null,
  preferDomainPack = false,
} = {}) {
  if (blueprint || preferDomainPack) {
    const dp = await selectDomainPackForBlueprint(templatesDir, blueprint || {}, { idea });
    if (dp.templateId) {
      return {
        templateId: dp.templateId,
        template: dp.template,
        qaQualified: true,
        match: { selected_template_id: dp.templateId },
        network: false,
        reason: dp.reason,
      };
    }
  }
  // v1.25: only the technical brief is matched. Meta prefixes / coordinator chatter never participate in scoring.
  idea = cleanBriefText(idea, { maxLen: 4000 });
  const aiIntent = hasExplicitAiAppIntent(idea);
  const ideaDomain = detectBriefDomain(idea);
  const ideaArchetype = detectBriefArchetype(idea);
  const network = await isNetworkAvailable();
  const match = await matchTemplates(templatesDir, idea, { limit });
  const catalog = await readTemplateCatalog(templatesDir);
  const byId = new Map(catalog.map((t) => [t.id, t]));
  const candidates = [];
  const explicitCrm = /\b(?:crm|erp|pipeline|sales\s*lead|clinic|hospital|patient|veterinary|th[úu]\s*y|ph[òo]ng\s*kh[áa]m|b[ệe]nh\s*nh[âa]n)\b/i.test(idea);
  const pushId = (id, score, why) => {
    if (!id) return;
    const t = byId.get(id);
    if (!isRealTemplate(t)) return;
    // Business apps (POS, F&B, booking...) never land on an AI-agent template unless the user asked for an AI agent.
    if (t.category === 'ai-agents' && !aiIntent) return;
    // Portfolio / photography / gallery ideas never land on CRM or ERP admin shells unless explicitly requested.
    if (ideaDomain === 'portfolio' && !explicitCrm && (t.category === 'business-crm' || t.category === 'erp-admin' || id === 'std-business-crm' || id === 'std-erp-admin')) return;
    // Playable 2D/canvas games never land on CRUD leaderboard templates unless explicitly marked canvas-game.
    if (ideaArchetype === 'canvas-game' && t.archetype !== 'canvas-game') return;
    if ((t.thinOverlay || t.fetch) && requireNetworkForThin && !network) return;
    candidates.push({ id, template: t, score, why });
  };

  if (preferredId) {
    const t = await getTemplateById(templatesDir, preferredId);
    if (isRealTemplate(t) && (!(t.thinOverlay || t.fetch) || network)) {
      return { templateId: t.id, template: t, match, network, reason: `user-selected real template «${t.id}»` };
    }
  }

  const matchScore = Number(match.match_score || 0);
  const matchedReqs = Array.isArray(match.matched_requirements) ? match.matched_requirements : [];
  const resultById = new Map((match.results || []).map((r) => [r.template_id, r]));

  if (match.selected_template_id) pushId(match.selected_template_id, matchScore + 20, 'matcher-top');
  for (const alt of match.alternative_template_ids || []) {
    const res = resultById.get(alt);
    // Never elevate an unrelated alternative (e.g. filebrowser for a milk-tea shop) when it matched 0 requirements.
    if (res && Array.isArray(res.matched_requirements) && res.matched_requirements.length > 0) {
      pushId(alt, Math.max(25, Number(res.score || 0) + 10), 'matcher-alt');
    }
  }
  const cat = match.selected?.category;
  if (cat) pushId(`std-${cat}`, 55, 'std-category');
  const ideaNorm = String(idea || '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
  const tokens = ideaNorm.split(/[^a-z0-9]+/).filter((w) => w.length > 2);
  if (network) {
    for (const t of catalog) {
      if (!(t.thinOverlay && t.instantiable && isRealTemplate(t))) continue;
      const hay = `${t.id} ${t.name} ${t.description} ${(t.tags || []).join(' ')}`.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
      let tokenHits = 0;
      let s = 0;
      for (const tok of tokens) {
        if (hay.includes(tok)) { tokenHits += 1; s += 10; }
      }
      if (tokenHits >= 2 || (cat && t.category === cat && tokenHits >= 1)) {
        pushId(t.id, s + (cat && t.category === cat ? 20 : 0), 'thin-upstream');
      }
    }
  }
  // Check hinted categories from missing_requirements when selected_template_id was null
  for (const miss of match.missing_requirements || []) {
    if (String(miss).startsWith('category:')) {
      const cName = String(miss).slice('category:'.length);
      pushId(`std-${cName}`, 48, 'hint-category');
    }
  }
  if ((match.selected_template_id || matchedReqs.length > 0) && matchScore >= 45) {
    for (const t of catalog) {
      if (String(t.id).startsWith('std-') && isRealTemplate(t)) pushId(t.id, 28, 'std-any');
    }
  }

  candidates.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  const seen = new Set();
  const ordered = [];
  for (const c of candidates) {
    if (seen.has(c.id)) continue;
    seen.add(c.id);
    ordered.push(c);
  }
  if (!ordered.length) {
    return {
      templateId: null,
      template: null,
      match,
      network,
      archetype: ideaArchetype,
      reason: ideaArchetype === 'canvas-game'
        ? 'Archetype "canvas-game" requires a custom playable canvas/game-loop build rather than a CRUD leaderboard template.'
        : 'No domain-matched template available — custom AI build is a better fit.',
    };
  }
  const best = ordered[0];
  const MIN_ACCEPT_SCORE = 50;
  if (Number(best.score || 0) < MIN_ACCEPT_SCORE && !preferredId) {
    return {
      templateId: null,
      template: null,
      archetype: ideaArchetype,
      match,
      network,
      reason: ideaArchetype === 'canvas-game'
        ? `Archetype "canvas-game" requires a custom playable canvas/game-loop build (${best.id} scored ${best.score} < ${MIN_ACCEPT_SCORE}).`
        : `Best template «${best.id}» scored only ${best.score} (< ${MIN_ACCEPT_SCORE}) — custom AI build is a better fit for this idea.`,
      weakCandidate: { id: best.id, score: best.score, why: best.why },
    };
  }
  const resolvedArchetype = (ideaArchetype === 'pos-register' || ideaArchetype === 'canvas-game')
    ? ideaArchetype
    : (best.template?.archetype || ideaArchetype || 'crud-admin');
  return {
    templateId: best.id,
    template: best.template,
    archetype: resolvedArchetype,
    match,
    network,
    reason: `real template «${best.id}» (${best.why}, score ${best.score}, archetype=${resolvedArchetype}); demos excluded`,
  };
}
