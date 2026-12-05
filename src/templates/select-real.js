import { matchTemplates, getTemplateById, readTemplateCatalog } from './library.js';

const DEMO_IDS = new Set(['hello-ai-app', 'sandbox-benchmark', 'demo', 'demo-app', 'sample-app']);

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
} = {}) {
  const network = await isNetworkAvailable();
  const match = await matchTemplates(templatesDir, idea, { limit });
  const catalog = await readTemplateCatalog(templatesDir);
  const byId = new Map(catalog.map((t) => [t.id, t]));
  const candidates = [];
  const pushId = (id, score, why) => {
    if (!id) return;
    const t = byId.get(id);
    if (!isRealTemplate(t)) return;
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
      reason: 'No domain-matched template available — custom AI build is a better fit.',
    };
  }
  const best = ordered[0];
  const MIN_ACCEPT_SCORE = 50;
  if (Number(best.score || 0) < MIN_ACCEPT_SCORE && !preferredId) {
    return {
      templateId: null,
      template: null,
      match,
      network,
      reason: `Best template «${best.id}» scored only ${best.score} (< ${MIN_ACCEPT_SCORE}) — custom AI build is a better fit for this idea.`,
      weakCandidate: { id: best.id, score: best.score, why: best.why },
    };
  }
  return {
    templateId: best.id,
    template: best.template,
    match,
    network,
    reason: `real template «${best.id}» (${best.why}, score ${best.score}); demos excluded`,
  };
}
