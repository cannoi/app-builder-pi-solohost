/**
 * Product depth checklist (v1.24.1 anti-demo).
 * Structural surface is not enough: reject template shells, in-memory-only shops,
 * and apps that never customized the starter template for the user's idea.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { listFiles } from '../utils/fsx.js';
import { professionalUiMetrics } from '../templates/first-run-quality.js';
import { QUALITY_THRESHOLDS } from '../quality/contract.js';
import { analyzeBackendFoundation, detectWeakOrderTotal } from '../quality/backend-foundation.js';
import { verifyRealBackendContract } from '../quality/backend-contract.js';

const SKIP = /(^|\/)(node_modules\/|\.git\/|artifacts\/|data\/)/;

async function readText(root, rel) {
  try {
    return await fs.readFile(path.join(root, rel), 'utf8');
  } catch {
    return '';
  }
}

function stripTags(html) {
  return String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const DOMAIN_STOP = new Set(('tao app ung dung xay dung lam cho toi mot cac nhung va hoac voi cua the quan ly he thong phan mem website web trang '
  + 'don gian nhieu mau sac bieu tuong muon nguoi chinh khong duoc sap xep theo danh muc chia giao dien toi sang kieu dang tinh nang ban hoc nhanh chong thiet lap xoa sua '
  + 'hang thuc tong ngay nho lon cung xem them them moi '
  + 'create build make app application system manager management simple small new the and for with that this from into user users '
  + 'core features feature screens screen mode diagnose builder deterministic diagnosis previous failed attempt evidence when present root cause patch check checks file files task goal hint error errors return explicit edits acceptance criteria template baseline custom customize customization '
  + 'agreed direction coordinator summary approved design notes build steps shop starter storefront catalog').split(/\s+/));

const BILINGUAL_DOMAIN_ALIASES = [
  ['ca phe', ['coffee', 'cafe', 'espresso', 'latte', 'ca phe', 'caphe']],
  ['tra sua', ['milk tea', 'boba', 'tra sua', 'trasua', 'tea']],
  ['thuc don', ['menu', 'thuc don', 'product', 'san pham', 'mon']],
  ['gio hang', ['cart', 'gio hang', 'basket', 'order', 'don hang']],
  ['doanh thu', ['revenue', 'sales', 'doanh thu', 'tong thu', 'earnings', 'total sales']],
  ['cua hang', ['shop', 'store', 'pos', 'cua hang', 'storefront']],
  ['kho hang', ['inventory', 'stock', 'warehouse', 'sku', 'kho hang', 'ton kho']],
  ['chi tieu', ['expense', 'budget', 'chi tieu', 'thu chi', 'ledger', 'spending']],
  ['khach hang', ['customer', 'client', 'crm', 'contact', 'khach hang']],
  ['lich hen', ['booking', 'appointment', 'schedule', 'calendar', 'lich hen', 'dat lich']],
  ['nha hang', ['restaurant', 'dining', 'table', 'nha hang', 'quan an']],
  ['tu vung', ['flashcard', 'vocabulary', 'vocab', 'tu vung', 'the hoc']],
];

/** Generic template vocabulary that must NOT count as domain customization. */
const TEMPLATE_GENERIC_TERMS = new Set([
  'menu', 'cart', 'shop', 'store', 'item', 'items', 'product', 'products', 'price', 'order', 'orders',
  'name', 'list', 'form', 'save', 'submit', 'health', 'dashboard', 'home', 'start', 'play', 'game',
  'notes', 'note', 'todo', 'task', 'tasks', 'user', 'users', 'admin', 'login',
]);

function foldDomain(s = '') {
  return String(s || '').toLowerCase().replace(/đ/g, 'd').normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
}

/** Remove internal Builder prompt wrappers and unanswered question bullets before keyword extraction. */
function cleanIdeaForDomainTerms(idea = '') {
  const lines = String(idea || '').split(/\r?\n/);
  const kept = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (/^(?:DIAGNOSE_AND_FIX|\[MISSION TASK|Goal:|Guidance from Evaluator|Acceptance:|Task focus paths|Forbidden paths|LIVE SERVER ROUTE|PANEL EVIDENCE PACK|Core features and screens:)/i.test(line)) {
      continue;
    }
    // Skip unanswered discovery questions (e.g. "- Bạn có muốn ...?")
    if (/^(?:[-*•]|\d+[.)])?\s*(?:bạn có muốn|bạn muốn|do you want|would you like|should we)/i.test(line) && /\?\s*$/.test(line)) {
      continue;
    }
    if (/^(?:Use the deterministic diagnosis|Do NOT return empty files)/i.test(line)) continue;
    kept.push(line.replace(/\*\*[^*]+:\*\*/g, ' '));
  }
  return kept.join(' ');
}

/** Terms from the user's idea that a domain-customized UI should contain (accent-folded, stop-words removed). */
export function domainTermsFromIdea(idea = '') {
  const cleaned = cleanIdeaForDomainTerms(idea);
  const toks = foldDomain(cleaned).split(/[^a-z0-9]+/).filter((w) => w.length >= 4 && !DOMAIN_STOP.has(w));
  return [...new Set(toks)].slice(0, 12);
}

/** Distinctive terms (exclude generic shop/template vocabulary). */
export function distinctiveDomainTerms(idea = '') {
  return domainTermsFromIdea(idea).filter((t) => !TEMPLATE_GENERIC_TERMS.has(t));
}

function ideaLooksLikeCommerce(idea = '') {
  return /\b(shop|store|cart|menu|order|orders|checkout|pos|inventory|catalog|product|products|milk[\s-]?tea|boba|cafe|coffee|restaurant|ban hang|cua hang|gio hang|don hang|tra sua|dat hang)\b/i.test(foldDomain(idea));
}

function ideaLooksLikeGame(idea = '') {
  return /\b(game|play|score|player|canvas|snake|shoot|arcade|tro choi)\b/i.test(String(idea || ''));
}

/**
 * Detect demo / template-shell signals from source text and metadata.
 * @returns {{ issues: string[], signals: object }}
 */
export function detectDemoShellSignals({ html = '', server = '', pkgJson = '', meta = null, idea = '' } = {}) {
  const issues = [];
  const signals = {
    originalTemplateUntouched: false,
    brandingSynced: false,
    appCustomized: null,
    templateId: null,
    inMemoryOnly: false,
    hardcodedDemoMenu: false,
    genericPackageName: false,
    genericReadme: false,
  };

  if (meta && typeof meta === 'object') {
    signals.brandingSynced = meta.brandingSynced === true;
    if (typeof meta.appCustomized === 'boolean') signals.appCustomized = meta.appCustomized;
    if (meta.originalTemplateUntouched === true && meta.appCustomized !== true) {
      signals.originalTemplateUntouched = true;
      issues.push('template_untouched');
    }
    if (meta.templateId) signals.templateId = String(meta.templateId);
  }

  const blob = `${server}\n${html}`;
  // In-memory arrays as sole data store (static file serving via fs does NOT count as data persistence)
  const hasMemStore = /\b(?:const|let|var)\s+(?:items|menu|cart|products|orders|notes|tasks|finances|inventory|staff|users)\s*=\s*\[/i.test(server);
  const hasDataPersist = /writeFileSync|writeFile\s*\(|appendFile\s*\(|better-sqlite|node:sqlite|CREATE TABLE|INSERT INTO|\.put\s*\(|level\(/i.test(server)
    || (/fs\.promises|from ['"]node:fs['"]|from ['"]fs['"]/.test(server)
        && /writeFile|appendFile|createWriteStream/.test(server)
        && /(orders?|products?|items?|menu|cart|notes?|tasks?|db|data)\b/i.test(server));
  if (hasMemStore && !hasDataPersist) {
    signals.inMemoryOnly = true;
    issues.push('data_in_memory_only');
  }

  // Stock template menu (Pearl Milk Tea / Taro / Matcha) still present → not customized
  if (/Pearl Milk Tea/i.test(blob) && /Taro Milk Tea/i.test(blob)) {
    signals.hardcodedDemoMenu = true;
    issues.push('demo_hardcoded_menu');
  }

  // Verbatim starter template marketing/placeholder copy still present → starter template was not rewritten
  const starterCopyHits = [
    /Browse curated items,\s*filter by category/i,
    /Featured collection/i,
    /Carefully selected/i,
    /Simple ordering/i,
    /Self-hosted data/i,
    /Direct to your own server\./i,
    /No items match the current filter\./i,
  ].filter((re) => re.test(html)).length;
  if (starterCopyHits >= 3) {
    signals.starterCopyUntouched = true;
    issues.push('ui_raw_template_leftovers');
  }

  try {
    const pkg = pkgJson ? JSON.parse(pkgJson) : null;
    if (pkg?.name && /^std-|^shop-starter|ecommerce-marketplace/i.test(pkg.name)) {
      signals.genericPackageName = true;
      issues.push('template_package_name');
    }
  } catch { /* ignore */ }

  if (/Standard SoloHost source template|Not a fork of a third-party product\. Customize with Builder AI/i.test(html + server)) {
    signals.genericReadme = true;
  }

  // Commerce idea but only thin catalog API surface
  if (ideaLooksLikeCommerce(idea)) {
    const hasOrderApi = /\/api\/orders|POST.*order/i.test(blob);
    const hasPersistOrders = hasDataPersist && /order/i.test(server);
    if (!hasOrderApi && signals.inMemoryOnly) {
      issues.push('commerce_workflow_missing');
    }
    if (signals.inMemoryOnly && !hasPersistOrders) {
      issues.push('commerce_no_persistence');
    }
    if (/class\s*=\s*["'][^"']*layout-sidebar_admin[^"']*["']/i.test(html)
        && /\b(Dashboard|Records|Detail)\b/i.test(html)) {
      signals.storefrontAdminShell = true;
      issues.push('storefront_stuck_in_admin_shell');
    }
    try {
      const weak = detectWeakOrderTotal(server);
      if (weak.weak) issues.push('order_total_not_server_side');
    } catch { /* ignore */ }
  }

  if (ideaLooksLikeGame(idea)) {
    const hasCanvasOrLoop = /<canvas[\s>]/i.test(html) || /requestAnimationFrame/i.test(blob);
    const hasInteractiveDomBoard = (
      /\b(?:caro-board|game-board|gameBoard|chess-board|board-grid|sudoku-grid|puzzle-grid|memory-grid|tic-tac-toe|data-cell|data-index|role=["']grid["'])\b/i.test(blob)
      && /\b(?:addEventListener|onclick|handleMove|checkWin|resetGame)\b/i.test(blob)
    );
    if (!hasCanvasOrLoop && !hasInteractiveDomBoard) {
      issues.push('game_surface_missing');
    }
  }

  // Flag generic-only /api/items or /api/:entity backends when the idea asks for domain CRUD entities.
  const ideaFold = foldDomain(idea);
  const routeMatches = [...String(server || '').matchAll(/\bapp\.(?:get|post|put|patch|delete)\s*\(\s*['"](\/api\/[^'"]+)['"]/gi)].map((m) => m[1]);
  const nonGenericRoutes = routeMatches.filter((r) => !/^\/api\/(?:items|:entity|meta|health|design-preset|auth|backup|restore)(?:\/|$)/i.test(r));
  const asksDomainCrud = /\b(watering|harvest|journal|garden|farm|booking|appointment|schedule|clinic|patient|expense|ledger|invoice|inventory|warehouse|recipe|workout|habit|classroom|student)\b/i.test(ideaFold);
  if (server && routeMatches.length > 0 && asksDomainCrud) {
    const hasMutatingDomainRoute = [...String(server || '').matchAll(/\bapp\.(?:post|put|patch|delete)\s*\(\s*['"](\/api\/[^'"]+)['"]/gi)]
      .some((m) => !/^\/api\/(?:items|:entity|auth|backup|restore)(?:\/|$)/i.test(m[1]));
    if (nonGenericRoutes.length === 0) {
      signals.genericApiOnly = true;
      issues.push('generic_api_only');
    } else if (!hasMutatingDomainRoute) {
      signals.domainCrudIncomplete = true;
      issues.push('domain_crud_routes_missing');
    }
  }

  return { issues: [...new Set(issues)], signals };
}

/**
 * @returns {{ ok: boolean, score: number, issues: string[], summary: string, metrics: object, tier: string }}
 */
export async function evaluateProductDepth(sourceDir, { name = '', idea = '', meta = null } = {}) {
  const issues = [];
  const files = (await listFiles(sourceDir).catch(() => [])).filter((f) => !SKIP.test(f));
  const set = new Set(files);
  const metrics = { files: files.length, htmlChars: 0, interactive: 0, routes: 0 };

  const hasPkg = set.has('package.json') || set.has('frontend/package.json') || set.has('go.mod') || set.has('requirements.txt');
  const hasDocker = set.has('Dockerfile');
  if (!hasPkg) issues.push('missing_package_json');
  if (!hasDocker) issues.push('missing_dockerfile');

  const htmlCandidates = ['public/index.html', 'index.html', 'src/public/index.html', 'views/index.html', 'frontend/index.html', 'client/index.html'];
  let html = '';
  let htmlPath = '';
  for (const rel of htmlCandidates) {
    if (set.has(rel)) {
      html = await readText(sourceDir, rel);
      htmlPath = rel;
      break;
    }
  }
  const serverCandidates = ['server.js', 'src/server.js', 'index.js', 'app.js', 'src/app.js'];
  let server = '';
  for (const rel of serverCandidates) {
    if (set.has(rel)) {
      server = await readText(sourceDir, rel);
      if (server.length > 80) break;
    }
  }

  const pkgJson = set.has('package.json') ? await readText(sourceDir, 'package.json') : '';
  let builderMeta = meta;
  if (!builderMeta && set.has('.builder-template.json')) {
    try {
      builderMeta = JSON.parse(await readText(sourceDir, '.builder-template.json'));
    } catch { /* ignore */ }
  }

  const visible = stripTags(html);
  metrics.htmlChars = visible.length;

  // Domain fidelity: distinctive terms + bilingual phrase aliases (handles short Vietnamese syllables like "cà phê", "từ vựng")
  const domainTerms = domainTermsFromIdea(idea);
  const distinctive = distinctiveDomainTerms(idea);
  const ideaFolded = foldDomain(cleanIdeaForDomainTerms(idea));
  const ideaAliasPhrases = BILINGUAL_DOMAIN_ALIASES.filter(([phrase]) => ideaFolded.includes(phrase));
  if (domainTerms.length >= 2 || ideaAliasPhrases.length >= 1) {
    let surface = visible;
    for (const rel of files) {
      if (/^(?:public|src\/public|frontend|client)\/.*\.(?:js|json|html)$/i.test(rel) && !/node_modules|\.min\./i.test(rel)) {
        surface += `\n${(await readText(sourceDir, rel)).slice(0, 60000)}`;
      }
    }
    // Include server visible strings for naming
    surface += `\n${server.slice(0, 40000)}`;
    const folded = foldDomain(surface);
    const aliasMatched = ideaAliasPhrases.filter(([, aliases]) => (
      aliases.some((a) => folded.includes(a))
    )).map(([phrase]) => phrase);
    const hitsAll = [...new Set([...domainTerms.filter((t) => folded.includes(t)), ...aliasMatched])];
    const hitsDistinct = [...new Set([...distinctive.filter((t) => folded.includes(t)), ...aliasMatched])];
    metrics.domainTerms = domainTerms;
    metrics.distinctiveTerms = distinctive;
    metrics.bilingualDomainHits = aliasMatched;
    metrics.domainHits = hitsAll.length;
    metrics.distinctiveHits = hitsDistinct.length;
    metrics.domainFidelity = (domainTerms.length || ideaAliasPhrases.length)
      ? Math.min(100, Math.round((hitsAll.length / Math.max(1, domainTerms.length || ideaAliasPhrases.length)) * 100))
      : 100;
    metrics.distinctiveFidelity = (distinctive.length || ideaAliasPhrases.length)
      ? Math.min(100, Math.round((hitsDistinct.length / Math.max(1, distinctive.length || ideaAliasPhrases.length)) * 100))
      : 100;

    // Require at least one distinctive or bilingual phrase hit when the idea has them; else fall back to any domain hit
    if ((distinctive.length >= 1 || ideaAliasPhrases.length >= 1) && hitsDistinct.length === 0) {
      issues.push('domain_not_customized');
    } else if (distinctive.length === 0 && ideaAliasPhrases.length === 0 && hitsAll.length === 0) {
      issues.push('domain_not_customized');
    }
  }

  const nameNorm = String(name || '').trim().toLowerCase();
  const visibleNorm = visible.toLowerCase();

  const blob = `${html}\n${server}`;
  if (/<form[\s>]/i.test(blob)) metrics.interactive += 1;
  if (/<button[\s>]/i.test(blob) || /type=["']submit["']/i.test(blob)) metrics.interactive += 1;
  if (/<input[\s>]/i.test(blob) || /<textarea[\s>]/i.test(blob) || /<select[\s>]/i.test(blob)) metrics.interactive += 1;
  if (/\bfetch\s*\(|XMLHttpRequest|axios\.|\/api\//i.test(blob)) metrics.interactive += 1;
  if (/<canvas[\s>]/i.test(blob) && /requestAnimationFrame|setInterval|getContext\s*\(\s*['"]2d['"]/i.test(blob)) metrics.interactive += 2;
  if (/addEventListener\s*\(\s*['"](?:keydown|keyup|pointerdown|touchstart|click)['"]/i.test(blob)) metrics.interactive += 1;

  const expressRoutes = (server.match(/\.(get|post|put|delete)\s*\(/gi) || []).length;
  const httpRoutes = (server.match(/(?:pathname|req\.url)\s*(?:===|==|\.startsWith\s*\()\s*['"]\/(?:api|health|items|products|orders|menu)/gi) || []).length;
  metrics.routes = Math.max(expressRoutes, httpRoutes, (server.match(/pathname\s*===\s*['"]\//g) || []).length);

  const genericOnly = /^(welcome|hello|my app|app builder|coming soon|todo)\b/i.test(visible)
    || (nameNorm && visibleNorm === nameNorm)
    || (nameNorm && visibleNorm.length > 0 && visibleNorm.replace(nameNorm, '').trim().length < 24);

  if (!html && metrics.routes < 2 && metrics.interactive < 1) {
    issues.push('no_ui_or_api_surface');
  }
  if (html && (visible.length < 40 || genericOnly) && metrics.interactive < 2) {
    issues.push('ui_name_shell');
  }
  if (files.length < 4) {
    issues.push('too_few_files');
  }
  if (metrics.interactive < 1 && metrics.routes < 2) {
    issues.push('no_user_action');
  }

  // Anti-demo shell detection
  const demo = detectDemoShellSignals({ html, server, pkgJson, meta: builderMeta, idea });
  for (const iss of demo.issues) {
    if (!issues.includes(iss)) issues.push(iss);
  }
  metrics.demoSignals = demo.signals;

  // Layer 3 Backend Contract Enforcement (zero localStorage entities / zero RAM mocks)
  const contract = await verifyRealBackendContract(sourceDir, { idea }).catch(() => null);
  if (contract) {
    metrics.backendContract = {
      ok: contract.ok,
      applicable: contract.applicable,
      status: contract.status,
      issueCodes: contract.issueCodes || [],
      persistenceType: contract.metrics?.persistenceType || 'none',
    };
    if (!contract.ok) {
      const codeMap = {
        LOCALSTORAGE_DATA_TRAP: 'localstorage_data_trap',
        CLIENT_MEMORY_ARRAY_TRAP: 'client_memory_array_trap',
        FORM_MISSING_API_CALL: 'form_missing_api_call',
        UI_API_ROUTE_MISMATCH: 'ui_api_route_mismatch',
        SERVER_MEMORY_ONLY_TRAP: 'data_in_memory_only',
        NO_DB_PERSISTENCE: 'data_in_memory_only',
      };
      for (const code of contract.issueCodes || []) {
        const mapped = codeMap[code] || code.toLowerCase();
        if (!issues.includes(mapped)) issues.push(mapped);
      }
    }
  }

  const cssFiles = files.filter((f) => /\.css$/i.test(f)).slice(0, 6);
  const cssParts = [];
  for (const rel of cssFiles) {
    const cssText = await readText(sourceDir, rel);
    if (cssText) cssParts.push(cssText);
  }
  const localeFiles = files
    .filter((f) => /^(?:(?:public|src\/public|frontend|client)\/)?(?:(?:i18n|locales)\/.*\.json|.*\.(?:js|mjs|jsx|ts|tsx|json|html))$/i.test(f))
    .filter((f) => /^(?:public|src\/public|frontend|client|i18n|locales)\//i.test(f))
    .slice(0, 24);
  const localeParts = [html];
  for (const rel of localeFiles) {
    if (rel === htmlPath) continue;
    localeParts.push((await readText(sourceDir, rel)).slice(0, 60000));
  }
  const pro = professionalUiMetrics(html, server, cssParts.join('\n'), localeParts.join('\n').slice(0, 180000));
  Object.assign(metrics, pro.metrics);
  for (const iss of pro.issues) {
    if (!issues.includes(iss)) issues.push(iss);
  }
  for (const required of ['ui_missing_viewport', 'ui_missing_mobile_layout', 'ui_missing_accessible_labels']) {
    if (pro.issues.includes(required) && !issues.includes(required)) issues.push(required);
  }
  const multilingualRequest = /\b(?:multilingual|multilingu[eü]|multilíngue|mehrsprachig|multiple languages?|several languages?|multi[-\s]?language|international(?:ization|isation)?|i18n|translations?|locali[sz](?:e|ation)|global audience)\b|đa ngôn ngữ|nhiều ngôn ngữ|quốc tế hóa|多语言|多語言|多言語|다국어|متعدد اللغات/iu.test(String(idea || ''));
  if (html && multilingualRequest && !metrics.hasLanguageFoundation && !issues.includes('ui_missing_i18n_foundation')) {
    issues.push('ui_missing_i18n_foundation');
  }

  // Score 0–100 (structural + penalties for demo signals)
  let score = 0;
  if (hasPkg) score += 12;
  if (hasDocker) score += 12;
  if (files.length >= 6) score += 12;
  else if (files.length >= 4) score += 6;
  if (metrics.htmlChars >= 120) score += 16;
  else if (metrics.htmlChars >= 40) score += 8;
  if (metrics.interactive >= 2) score += 16;
  else if (metrics.interactive >= 1) score += 8;
  if (metrics.routes >= 3) score += 12;
  else if (metrics.routes >= 1) score += 6;
  if ((metrics.cssChars || 0) >= 200) score += 8;
  else if ((metrics.cssChars || 0) >= 80) score += 4;
  if (metrics.hasLayout) score += 4;
  // Bonus for real domain customization / persistence
  if ((metrics.distinctiveFidelity || 0) >= 50) score += 10;
  else if ((metrics.domainFidelity || 0) >= 50 && (metrics.distinctiveHits || 0) > 0) score += 6;
  if (demo.signals.inMemoryOnly === false && /writeFile|sqlite|CREATE TABLE/i.test(server)) score += 8;

  score = Math.min(100, score);

  // Caps for serious defects
  if (issues.includes('ui_unprofessional_bare')) score = Math.min(score, QUALITY_THRESHOLDS.FIRST_RUN.HARD_FAIL_CAP);
  if (issues.includes('api_ui_field_mismatch')) score = Math.min(score, QUALITY_THRESHOLDS.FIRST_RUN.API_MISMATCH_CAP);
  if (issues.includes('template_untouched') || issues.includes('demo_hardcoded_menu') || issues.includes('ui_raw_template_leftovers')) {
    score = Math.min(score, QUALITY_THRESHOLDS.FIRST_RUN.DEMO_SHELL_CAP ?? 48);
  }
  if (issues.includes('localstorage_data_trap') || issues.includes('client_memory_array_trap') || issues.includes('form_missing_api_call') || issues.includes('ui_api_route_mismatch')) {
    score = Math.min(score, QUALITY_THRESHOLDS.FIRST_RUN.DEMO_SHELL_CAP ?? 48);
  }
  if (issues.includes('data_in_memory_only') && ideaLooksLikeCommerce(idea)) {
    score = Math.min(score, QUALITY_THRESHOLDS.FIRST_RUN.DEMO_SHELL_CAP ?? 48);
  }
  if (issues.includes('generic_api_only') || issues.includes('domain_crud_routes_missing')) {
    score = Math.min(score, QUALITY_THRESHOLDS.FIRST_RUN.API_MISMATCH_CAP ?? 52);
  }
  // P0.4: domain_not_customized is a warning (triggers 1 follow-up Agent pass), NOT a hard-fail/delete.
  const hardFailures = [
    'ui_name_shell', 'no_ui_or_api_surface', 'no_user_action',
    'ui_unprofessional_bare', 'api_ui_field_mismatch',
    'ui_missing_viewport', 'ui_missing_mobile_layout', 'ui_missing_accessible_labels',
    'ui_missing_i18n_foundation', 'ui_empty_i18n_keys',
    // Anti-demo & real backend contract hard fails
    'template_untouched',
    'demo_hardcoded_menu',
    'ui_raw_template_leftovers',
    'commerce_workflow_missing',
    'commerce_no_persistence',
    'data_in_memory_only',
    'localstorage_data_trap',
    'client_memory_array_trap',
    'form_missing_api_call',
    'ui_api_route_mismatch',
    'generic_api_only',
    'domain_crud_routes_missing',
    'game_surface_missing',
  ];

  const ok = score >= QUALITY_THRESHOLDS.PRODUCT_MIN && !hardFailures.some((issue) => issues.includes(issue));

  const baselineOnly = issues.includes('template_untouched')
    || issues.includes('demo_hardcoded_menu')
    || issues.includes('ui_raw_template_leftovers')
    || issues.includes('domain_not_customized');
  const domainWarn = issues.includes('domain_not_customized')
    ? ' ⚠ Warning: consider adding more domain-specific labels/screens from the user idea.'
    : '';
  const baselineNote = baselineOnly
    ? (issues.includes('template_untouched') || issues.includes('demo_hardcoded_menu') || issues.includes('ui_raw_template_leftovers')
      ? ' ⚠ TEMPLATE_BASELINE_ONLY / DEMO_SHELL: starter template was not customized into a real product for your idea.'
      : ` ⚠ TEMPLATE_BASELINE_ONLY:${domainWarn}`)
    : domainWarn;
  const summary = (ok
    ? `Product checklist passed (score ${score}/100, min ${QUALITY_THRESHOLDS.PRODUCT_MIN}).`
    : `Product checklist failed (score ${score}/100, min ${QUALITY_THRESHOLDS.PRODUCT_MIN}): app looks incomplete (${issues.join(', ') || 'thin shell'}).`) + baselineNote;

  return {
    ok,
    score,
    issues,
    summary,
    tier: baselineOnly ? 'TEMPLATE_BASELINE_ONLY' : 'CUSTOMIZED',
    metrics: { ...metrics, htmlPath, nameOnly: Boolean(genericOnly) },
  };
}

export function isLocalDefaults(meta) {
  return String(meta?.source || '') === 'local-defaults';
}

export function hasConfiguredAi(ai, cfg) {
  try {
    if (ai?.status) {
      const s = ai.status();
      if (s?.configured || s?.gemini || s?.deepseek) return true;
    }
  } catch { /* ignore */ }
  const c = cfg?.ai || {};
  return Boolean(c.geminiKey || c.deepseekKey || c.openaiKey || c.apiKey);
}
