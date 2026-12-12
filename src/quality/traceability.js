/**
 * Requirement → implementation → evidence traceability (v1.24.2).
 * Deterministic extraction for common product domains when AI blueprint is absent.
 */

function fold(s = '') {
  return String(s || '').toLowerCase().replace(/đ/g, 'd').normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
}

export const PRIORITY = Object.freeze({
  CORE_REQUIRED: 'CORE_REQUIRED',
  IMPORTANT: 'IMPORTANT',
  OPTIONAL: 'OPTIONAL',
  FUTURE_ENHANCEMENT: 'FUTURE_ENHANCEMENT',
});

/**
 * Build a minimal product requirement matrix from the user idea (no AI required).
 */
export function inferRequirementsFromIdea(idea = '', { language = 'en' } = {}) {
  const text = fold(idea);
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

  const commerce = /\b(shop|store|cart|menu|order|checkout|pos|inventory|catalog|product|milk.?tea|boba|cafe|coffee|restaurant|ban hang|cua hang|gio hang|don hang|tra sua)\b/.test(text);
  const game = /\b(game|play|score|player|canvas|snake|shoot|arcade|tro choi)\b/.test(text);
  const notes = /\b(note|notes|todo|task|tasks|ghi chu|viec can lam)\b/.test(text);
  const crm = /\b(crm|customer|lead|pipeline|khach hang)\b/.test(text);

  if (commerce) {
    push('REQ-MENU-001', 'Product/menu catalog with prices', PRIORITY.CORE_REQUIRED, {
      routes: ['/api/menu', '/api/products'], keywords: ['menu', 'product', 'price'],
    });
    push('REQ-CART-001', 'Cart or order line items the user can change', PRIORITY.CORE_REQUIRED, {
      routes: ['/api/cart', '/api/orders'], keywords: ['cart', 'order'],
    });
    push('REQ-ORDER-001', 'Create and list orders with status', PRIORITY.CORE_REQUIRED, {
      routes: ['/api/orders'], keywords: ['order', 'status'],
    });
    push('REQ-DATA-001', 'Business data persists across restart (not memory-only)', PRIORITY.CORE_REQUIRED, {
      persist: true,
    });
    push('REQ-CAT-001', 'Categories or variants for products', PRIORITY.IMPORTANT, {
      keywords: ['category', 'variant', 'size', 'topping'],
    });
  }

  if (game) {
    push('REQ-GAME-001', 'Interactive play surface (canvas or equivalent)', PRIORITY.CORE_REQUIRED, {
      canvas: true, keywords: ['play', 'start', 'score'],
    });
    push('REQ-GAME-002', 'Start / restart game control works', PRIORITY.CORE_REQUIRED, {
      keywords: ['start', 'play', 'restart'],
    });
  }

  if (notes) {
    push('REQ-NOTES-001', 'Create, list, and delete notes/tasks', PRIORITY.CORE_REQUIRED, {
      routes: ['/api/notes', '/api/tasks', '/api/items'], keywords: ['note', 'task'],
    });
    push('REQ-DATA-001', 'Notes persist across restart', PRIORITY.CORE_REQUIRED, { persist: true });
  }

  if (crm) {
    push('REQ-CRM-001', 'Customer records CRUD', PRIORITY.CORE_REQUIRED, {
      routes: ['/api/customers', '/api/contacts'], keywords: ['customer', 'contact'],
    });
    push('REQ-DATA-001', 'CRM data persists across restart', PRIORITY.CORE_REQUIRED, { persist: true });
  }

  return {
    idea: String(idea || '').slice(0, 500),
    domain: commerce ? 'commerce' : game ? 'game' : notes ? 'notes' : crm ? 'crm' : 'generic',
    requirements: reqs,
    coreCount: reqs.filter((r) => r.priority === PRIORITY.CORE_REQUIRED).length,
  };
}

/**
 * Trace requirements against source text (static). Does not invent PASS without evidence.
 */
export function traceRequirementsAgainstSource(requirementsMatrix, { server = '', html = '', pkg = '', meta = null } = {}) {
  const blob = `${server}\n${html}\n${pkg}`.toLowerCase();
  const rows = [];

  for (const req of requirementsMatrix?.requirements || []) {
    const signals = req.signals || {};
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
      const memOnly = /\b(?:const|let|var)\s+(?:items|menu|cart|products|orders|notes|tasks)\s*=\s*\[/i.test(server)
        && !/writeFile|better-sqlite|CREATE TABLE|INSERT INTO/i.test(server);
      if (memOnly || meta?.originalTemplateUntouched === true) {
        implemented = false;
        evidence = ['memory-only-or-template-untouched'];
      } else if (/writeFile|better-sqlite|CREATE TABLE|INSERT INTO/i.test(server)) {
        implemented = true;
        evidence.push('persist');
      } else {
        implemented = false;
        evidence.push('no-persist-evidence');
      }
    }

    let status = 'NOT_TESTED';
    if (signals.persist && evidence.includes('memory-only-or-template-untouched')) status = 'FAILED';
    else if (implemented && evidence.length) status = 'IMPLEMENTED_STATIC'; // not runtime verified
    else if (!implemented) status = 'NOT_IMPLEMENTED';

    rows.push({
      id: req.id,
      description: req.description,
      priority: req.priority,
      status,
      evidence,
      // Runtime verification still required for CORE_REQUIRED before PRODUCT_ACCEPTED
      runtimeStatus: 'NOT_TESTED',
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
    summary: `${coreImplemented}/${core.length} core requirements present in source (static); runtime still NOT_TESTED.`,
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
