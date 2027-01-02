/**
 * Requirement -> implementation -> evidence traceability (v1.51.0).
 * Contextual AI domain classification is synced via domain-classifier.js with
 * deterministic fallback only when AI is absent, errors, or returns invalid domain.
 */
import {
  VALID_DOMAINS,
  normalizeClassifiedDomain,
  fallbackDetectDomainFromIdea,
  classifyDomainWithAi,
} from './domain-classifier.js';

export { VALID_DOMAINS, normalizeClassifiedDomain, classifyDomainWithAi };

export const PRIORITY = Object.freeze({
  CORE_REQUIRED: 'CORE_REQUIRED',
  IMPORTANT: 'IMPORTANT',
  OPTIONAL: 'OPTIONAL',
  FUTURE_ENHANCEMENT: 'FUTURE_ENHANCEMENT',
});

/**
 * Build a product requirement matrix from the user idea & resolved domain.
 * When `domain` is supplied (e.g. from AI classifier), keyword matching is NOT used.
 */
export function inferRequirementsFromIdea(idea = '', { language = 'en', domain = null, domainSource = null } = {}) {
  const reqs = [];
  const push = (id, description, priority = PRIORITY.CORE_REQUIRED, signals = {}) => {
    reqs.push({
      id,
      description,
      priority,
      signals,
      language,
    });
  };

  // Always for any app
  push('REQ-BOOT-001', 'App starts and serves a health endpoint', PRIORITY.CORE_REQUIRED, {
    routes: ['/health', '/api/health'],
  });
  push('REQ-UI-001', 'Primary UI is usable on mobile and desktop', PRIORITY.CORE_REQUIRED, {
    html: true, viewport: true,
  });

  const suppliedDomain = normalizeClassifiedDomain(domain);
  const resolvedDomain = suppliedDomain || fallbackDetectDomainFromIdea(idea);
  const resolvedSource = domainSource || (suppliedDomain ? 'ai' : 'fallback');

  if (resolvedDomain === 'commerce') {
    push('REQ-MENU-001', 'Product/menu catalog with prices', PRIORITY.CORE_REQUIRED, {
      routes: ['/api/menu', '/api/products', '/api/items'], keywords: ['menu', 'product', 'item', 'price', 'gia'],
    });
    push('REQ-CART-001', 'Cart or order line items the user can change', PRIORITY.CORE_REQUIRED, {
      routes: ['/api/cart', '/api/orders'], keywords: ['cart', 'order', 'gio hang', 'don hang'],
    });
    push('REQ-ORDER-001', 'Create and list orders with status', PRIORITY.CORE_REQUIRED, {
      routes: ['/api/orders'], keywords: ['order', 'status', 'don hang'],
    });
    push('REQ-DATA-001', 'Business data persists across restart (not memory-only)', PRIORITY.CORE_REQUIRED, {
      persist: true,
    });
    push('REQ-CAT-001', 'Categories or variants for products', PRIORITY.IMPORTANT, {
      keywords: ['category', 'variant', 'size', 'topping', 'danh muc'],
    });
  } else if (resolvedDomain === 'education') {
    push('REQ-EDU-001', 'Create, study, and organize flashcards, quizzes, or lessons', PRIORITY.CORE_REQUIRED, {
      routes: ['/api/cards', '/api/decks', '/api/lessons', '/api/quiz', '/api/items'],
      keywords: ['flashcard', 'card', 'deck', 'lesson', 'quiz', 'study', 'front', 'back', 'the', 'hoc', 'on tap'],
    });
    push('REQ-EDU-002', 'Interactive practice/review or study progress tracking', PRIORITY.CORE_REQUIRED, {
      keywords: ['flip', 'reveal', 'progress', 'score', 'master', 'review', 'practice', 'lat', 'tien do', 'luyen tap'],
    });
    push('REQ-DATA-001', 'Study decks, cards, and progress persist across restart', PRIORITY.CORE_REQUIRED, {
      persist: true,
    });
  } else if (resolvedDomain === 'game') {
    push('REQ-GAME-001', 'Interactive play surface (canvas or equivalent)', PRIORITY.CORE_REQUIRED, {
      canvas: true, keywords: ['play', 'start', 'score', 'choi'],
    });
    push('REQ-GAME-002', 'Start / restart game control works', PRIORITY.CORE_REQUIRED, {
      keywords: ['start', 'play', 'restart', 'bat dau', 'choi lai'],
    });
  } else if (resolvedDomain === 'notes') {
    push('REQ-NOTES-001', 'Create, list, and delete notes/tasks', PRIORITY.CORE_REQUIRED, {
      routes: ['/api/notes', '/api/tasks', '/api/items'], keywords: ['note', 'task', 'todo', 'ghi chu', 'viec'],
    });
    push('REQ-DATA-001', 'Notes/tasks persist across restart', PRIORITY.CORE_REQUIRED, { persist: true });
  } else if (resolvedDomain === 'crm') {
    push('REQ-CRM-001', 'Customer records CRUD', PRIORITY.CORE_REQUIRED, {
      routes: ['/api/customers', '/api/contacts', '/api/leads', '/api/items'], keywords: ['customer', 'contact', 'khach hang'],
    });
    push('REQ-DATA-001', 'CRM data persists across restart', PRIORITY.CORE_REQUIRED, { persist: true });
  } else if (resolvedDomain === 'finance') {
    push('REQ-FIN-001', 'Income/expense records and budget totals', PRIORITY.CORE_REQUIRED, {
      routes: ['/api/transactions', '/api/expenses', '/api/budgets', '/api/items'], keywords: ['expense', 'amount', 'budget', 'chi tieu', 'ngan sach'],
    });
    push('REQ-DATA-001', 'Financial records persist across restart', PRIORITY.CORE_REQUIRED, { persist: true });
  } else if (resolvedDomain === 'booking') {
    push('REQ-BOOK-001', 'Booking/appointment creation and schedule view', PRIORITY.CORE_REQUIRED, {
      routes: ['/api/bookings', '/api/appointments', '/api/items'], keywords: ['booking', 'appointment', 'schedule', 'dat lich', 'lich hen'],
    });
    push('REQ-DATA-001', 'Bookings persist across restart', PRIORITY.CORE_REQUIRED, { persist: true });
  } else if (resolvedDomain === 'health') {
    push('REQ-HEALTH-001', 'Health/fitness entry logging and history', PRIORITY.CORE_REQUIRED, {
      routes: ['/api/entries', '/api/logs', '/api/workouts', '/api/items'], keywords: ['workout', 'health', 'log', 'metric', 'suc khoe'],
    });
    push('REQ-DATA-001', 'Health entries persist across restart', PRIORITY.CORE_REQUIRED, { persist: true });
  } else if (resolvedDomain === 'media') {
    push('REQ-MEDIA-001', 'Media gallery/collection browsing and management', PRIORITY.CORE_REQUIRED, {
      routes: ['/api/media', '/api/gallery', '/api/items'], keywords: ['gallery', 'photo', 'media', 'portfolio', 'anh'],
    });
    push('REQ-DATA-001', 'Media library metadata persists across restart', PRIORITY.CORE_REQUIRED, { persist: true });
  } else if (resolvedDomain === 'social') {
    push('REQ-SOCIAL-001', 'Posts, messages, or community interactions', PRIORITY.CORE_REQUIRED, {
      routes: ['/api/posts', '/api/messages', '/api/comments', '/api/items'], keywords: ['post', 'message', 'comment', 'bai viet'],
    });
    push('REQ-DATA-001', 'Community data persists across restart', PRIORITY.CORE_REQUIRED, { persist: true });
  } else if (resolvedDomain === 'ops') {
    push('REQ-OPS-001', 'Service/node health monitoring and status list', PRIORITY.CORE_REQUIRED, {
      routes: ['/api/targets', '/api/checks', '/api/monitors', '/api/items'], keywords: ['monitor', 'status', 'uptime', 'alert', 'check'],
    });
    push('REQ-DATA-001', 'Monitoring targets persist across restart', PRIORITY.CORE_REQUIRED, { persist: true });
  } else if (resolvedDomain === 'cms') {
    push('REQ-CMS-001', 'Articles/content creation and publishing', PRIORITY.CORE_REQUIRED, {
      routes: ['/api/articles', '/api/posts', '/api/items'], keywords: ['article', 'post', 'publish', 'bai viet'],
    });
    push('REQ-DATA-001', 'Published content persists across restart', PRIORITY.CORE_REQUIRED, { persist: true });
  }

  return {
    idea: String(idea || '').slice(0, 500),
    domain: resolvedDomain,
    domainSource: resolvedSource,
    requirements: reqs,
    coreCount: reqs.filter((r) => r.priority === PRIORITY.CORE_REQUIRED).length,
  };
}

/**
 * Resolve domain contextually via existing AI (once) and build synchronized requirement matrix.
 */
export async function inferRequirementsWithAi(idea = '', {
  language = 'en',
  ai = null,
  domain = null,
  sourceDir = '',
  projectId = null,
} = {}) {
  const cls = await classifyDomainWithAi(idea, {
    ai,
    cachedDomain: domain || '',
    sourceDir,
    projectId,
  });
  return inferRequirementsFromIdea(idea, {
    language,
    domain: cls.domain,
    domainSource: cls.source,
  });
}

const PERSIST_EVIDENCE_RE = /writeFile|writeFileSync|node:sqlite|DatabaseSync|better-sqlite|CREATE\s+TABLE|INSERT\s+INTO/i;

/**
 * Trace requirements against source text (static). Does not invent PASS without evidence.
 */
export function traceRequirementsAgainstSource(requirementsMatrix, {
  server = '',
  html = '',
  pkg = '',
  meta = null,
  appJs = '',
  runtimeOk = null,
} = {}) {
  const blob = `${server}\n${html}\n${appJs}\n${pkg}`.toLowerCase();
  const rows = [];

  for (const req of requirementsMatrix?.requirements || []) {
    const signals = req.signals || {};
    const hasExplicitSignals = Object.keys(signals).length > 0;
    let implemented = false;
    let evidence = [];

    if (Array.isArray(signals.routes)) {
      for (const route of signals.routes) {
        if (blob.includes(String(route).toLowerCase())) {
          implemented = true;
          evidence.push(`route:${route}`);
        }
      }
    }
    if (Array.isArray(signals.keywords)) {
      const hits = signals.keywords.filter((k) => blob.includes(String(k).toLowerCase()));
      if (hits.length) {
        implemented = true;
        evidence.push(`keywords:${hits.join(',')}`);
      }
    }
    if (signals.canvas) {
      if (/<canvas|requestanimationframe/.test(blob)) {
        implemented = true;
        evidence.push('canvas');
      }
    }
    if (signals.html) {
      if (html && html.length > 80) {
        implemented = true;
        evidence.push('html');
      }
    }
    if (signals.viewport) {
      if (/viewport/i.test(html)) {
        implemented = true;
        evidence.push('viewport');
      }
    }
    if (signals.persist) {
      const memOnly = /\b(?:const|let|var)\s+(?:items|menu|cart|products|orders|notes|tasks|cards|decks|records|transactions|bookings)\s*=\s*\[/i.test(server)
        && !PERSIST_EVIDENCE_RE.test(server);
      if (memOnly || meta?.originalTemplateUntouched === true) {
        implemented = false;
        evidence = ['memory-only-or-template-untouched'];
      } else if (PERSIST_EVIDENCE_RE.test(server)) {
        implemented = true;
        evidence.push('persist');
      } else {
        implemented = false;
        evidence.push('no-persist-evidence');
      }
    }

    // Blueprint MUST rows often arrive with verifiableBy instead of custom signals{}
    if (!hasExplicitSignals && (req.fromBlueprint || req.verifiableBy)) {
      const vb = String(req.verifiableBy || '').toLowerCase();
      const desc = String(req.description || '').toLowerCase();
      if (vb === 'ui_render' || /\b(render|screens?|viewports?|mobile|desktop|layout)\b/.test(desc)) {
        if (html && html.length > 80 && /viewport/i.test(html)) {
          implemented = true;
          evidence.push('ui_render:html+viewport');
          if (runtimeOk === true) evidence.push('runtime:passed');
        }
      } else if (vb === 'persistence_restart' || /\b(persist|restart|sqlite|database|records?)\b/.test(desc)) {
        const hasPersist = PERSIST_EVIDENCE_RE.test(server);
        if (hasPersist && meta?.originalTemplateUntouched !== true) {
          implemented = true;
          evidence.push('persist:durable');
        } else {
          implemented = false;
          evidence.push('no-persist-evidence');
        }
      } else if (vb === 'api_crud' || /\b(400|validat\w*|inline error|invalid input|api|crud)\b/.test(desc)) {
        const has400 = /(?:status\s*\(\s*400\s*\)|writeHead\s*\(\s*400|,\s*400\s*[,)])/i.test(server);
        const hasMutation = /\/api\/[\s\S]{0,160}(?:POST|PUT|PATCH|DELETE)/i.test(server)
          || /\.(?:post|put|patch|delete)\s*\(\s*['"]\/api\//i.test(server);
        if (has400 && hasMutation) {
          implemented = true;
          evidence.push('api_validation:400+crud');
        }
      } else if (desc) {
        const words = desc.split(/[^a-z0-9]+/).filter((w) => w.length >= 5);
        const matched = words.filter((w) => blob.includes(w));
        if (matched.length >= Math.min(2, words.length) && matched.length > 0 && meta?.originalTemplateUntouched !== true) {
          implemented = true;
          evidence.push(`keywords:${matched.slice(0, 4).join(',')}`);
        }
      }
    }

    let status = 'NOT_TESTED';
    if ((signals.persist || req.verifiableBy === 'persistence_restart') && evidence.includes('memory-only-or-template-untouched')) status = 'FAILED';
    else if (implemented && evidence.length) status = 'IMPLEMENTED_STATIC'; // not runtime verified
    else if (!implemented) status = 'NOT_IMPLEMENTED';

    rows.push({
      id: req.id,
      description: req.description,
      priority: req.priority,
      ...(req.verifiableBy ? { verifiableBy: req.verifiableBy } : {}),
      status,
      evidence,
      // Runtime verification still required for CORE_REQUIRED before PRODUCT_ACCEPTED
      runtimeStatus: runtimeOk === true ? 'PASSED' : (runtimeOk === false ? 'FAILED' : 'NOT_TESTED'),
    });
  }

  const core = rows.filter((r) => r.priority === PRIORITY.CORE_REQUIRED);
  const coreImplemented = core.filter((r) => r.status === 'IMPLEMENTED_STATIC' || r.status === 'PASSED').length;
  const coreFailed = core.filter((r) => r.status === 'FAILED' || r.status === 'NOT_IMPLEMENTED').length;

  return {
    rows,
    coreTotal: core.length,
    coreImplemented,
    coreFailed,
    /** Static presence only — never claims PRODUCT_ACCEPTED */
    coreCoveredStatically: core.length > 0 && coreFailed === 0 && coreImplemented === core.length,
    summary: `${coreImplemented}/${core.length} core requirements present in source (static); runtime still ${runtimeOk === true ? 'PASSED' : runtimeOk === false ? 'FAILED' : 'NOT_TESTED'}.`,
  };
}

/**
 * Merge AI/blueprint MUST acceptance into the requirement matrix (CORE_REQUIRED).
 */
export function mergeBlueprintRequirements(matrix, blueprint = null) {
  if (!blueprint || typeof blueprint !== 'object') return matrix;
  const extra = [];
  const acceptance = Array.isArray(blueprint.acceptance) ? blueprint.acceptance : [];
  let i = 0;
  for (const a of acceptance) {
    const level = String(a?.level || a?.priority || '').toUpperCase();
    if (level !== 'MUST' && level !== 'CORE' && level !== 'CORE_REQUIRED') continue;
    i += 1;
    extra.push({
      id: a.id || `REQ-BP-MUST-${String(i).padStart(3, '0')}`,
      description: String(a.description || a.text || a.requirement || 'Blueprint MUST criterion').slice(0, 240),
      priority: PRIORITY.CORE_REQUIRED,
      signals: a.signals || {},
      ...(a.verifiableBy ? { verifiableBy: a.verifiableBy } : {}),
      fromBlueprint: true,
    });
  }
  if (!extra.length) return matrix;
  return {
    ...matrix,
    requirements: [...(matrix.requirements || []), ...extra],
    coreCount: (matrix.coreCount || 0) + extra.length,
  };
}
