/**
 * Implementation Blueprint v2.0 (`light` | `full`) — unified Panel-to-Agent bridge.
 *
 * Supports all 5 development scenarios:
 *   - CREATE         : New app (usually template-grounded or clean minimal shell)
 *   - IMPROVE        : Add capabilities / UI / routes to an existing app
 *   - UPGRADE        : Architectural, dependency, SoloHost, or multi-module upgrade
 *   - FIX            : Bugfix, syntax/runtime error, UI/API wiring defect
 *   - CHANGE_FEATURE : Modify/swap an existing feature, theme, font, i18n, or selected UI element
 *
 * Design rules:
 *   1. Compact & structured (core files & patch anchors only — never generates full app before approval).
 *   2. Every fileDraftsOrPatches entry carries `baseFileHash` + `draftConfidence` for P2 hash-safe reuse.
 *   3. Verification contract strictly forbids unverified/skipped checks from passing.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { isMultiLangRequest } from '../runtime/app-data-inspector.js';

export const IMPLEMENTATION_BLUEPRINT_VERSION = '2.0';

export const BLUEPRINT_SCENARIOS = Object.freeze([
  'CREATE',
  'IMPROVE',
  'UPGRADE',
  'FIX',
  'CHANGE_FEATURE',
]);

export const BLUEPRINT_VARIANTS = Object.freeze(['light', 'full']);

const UPGRADE_RE = /(?<![\p{L}\p{N}_])(nâng\s*cấp|upgrade|migrate|di\s*trú|chuyển\s*sang|redesign|toàn\s*bộ|kiến\s*trúc|solohost|docker|pi\s*sdk|re-?architect|modernize)(?![\p{L}\p{N}_])/iu;
const FIX_RE = /(?<![\p{L}\p{N}_])(sửa\s*lỗi|sửa|khắc\s*phục|bị\s*lỗi|lỗi|không\s*(?:chạy|hoạt\s*động|mở|bấm|lưu|thấy|hiển\s*thị|tải)|crash|broken|bug(?:fix)?|fix|repair|debug|error|exception|syntaxerror|referenceerror|404|500|502)(?![\p{L}\p{N}_])/iu;
const CHANGE_FEATURE_RE = /(?<![\p{L}\p{N}_])(đổi|thay\s*(?:đổi|bằng|sang)|chỉnh\s*sửa|cập\s*nhật|giao\s*diện|theme|màu|font|phông\s*chữ|ngôn\s*ngữ|đa\s*ngôn\s*ngữ|multi[-\s]?lang|i18n|replace|swap|change|rename|restyle|layout|ẩn|bỏ|xóa|gỡ)(?![\p{L}\p{N}_])/iu;

function cleanStr(v, max = 320) {
  return String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function normPath(p = '') {
  return String(p || '').trim().replace(/\\/g, '/').replace(/^\/+/, '');
}

function shortHash(text = '') {
  return createHash('sha256').update(String(text || '')).digest('hex').slice(0, 16);
}

function safeResolve(rootDir, rel) {
  const root = path.resolve(String(rootDir || ''));
  const clean = normPath(rel);
  if (!clean || clean.includes('\0') || clean.split('/').includes('..')) return null;
  const abs = path.resolve(root, clean);
  if (abs !== root && !abs.startsWith(root + path.sep)) return null;
  return abs;
}

async function readFileHashAndText(rootDir, rel) {
  if (!rootDir) return { exists: false, hash: 'NEW_FILE', content: null };
  const abs = safeResolve(rootDir, rel);
  if (!abs) return { exists: false, hash: 'NEW_FILE', content: null };
  try {
    const content = await fs.readFile(abs, 'utf8');
    return { exists: true, hash: shortHash(content), content };
  } catch {
    return { exists: false, hash: 'NEW_FILE', content: null };
  }
}

function fileRole(rel = '') {
  const p = normPath(rel).toLowerCase();
  if (/(?:^|\/)(?:server|index|app)\.(?:[cm]?js|ts)$/.test(p) && !p.startsWith('public/')) return 'backend_entry';
  if (/routes?|api|controller/.test(p)) return 'api';
  if (/db|schema|sql|sqlite|model|store/.test(p)) return 'database';
  if (/package\.json|dockerfile|compose|config_options/.test(p)) return 'runtime_config';
  if (/\.html?$/.test(p)) return 'ui_markup';
  if (/\.(?:css|scss)$/.test(p)) return 'ui_styles';
  if (/^public\/.*\.(?:[cm]?js|ts|jsx|tsx)$/.test(p)) return 'ui_script';
  if (/test/.test(p)) return 'tests';
  return 'module';
}

export function inferBlueprintScenario({
  scenario = null,
  isNewApp = false,
  isUpgrade = false,
  isQuickFix = false,
  isRepair = false,
  changeSpec = null,
  selectedElement = null,
  message = '',
} = {}) {
  const explicit = String(scenario || '').trim().toUpperCase().replace(/[\s-]+/g, '_');
  if (BLUEPRINT_SCENARIOS.includes(explicit)) return explicit;
  if (isNewApp) return 'CREATE';
  if (isUpgrade || UPGRADE_RE.test(String(message || ''))) return 'UPGRADE';
  if (isRepair || changeSpec?.kind === 'bugfix' || (isQuickFix && FIX_RE.test(String(message || '')))) return 'FIX';
  if (selectedElement || ['theme', 'font', 'language', 'layout', 'content'].includes(changeSpec?.kind)) return 'CHANGE_FEATURE';
  if (FIX_RE.test(String(message || ''))) return 'FIX';
  if (CHANGE_FEATURE_RE.test(String(message || ''))) return 'CHANGE_FEATURE';
  return 'IMPROVE';
}

export function selectBlueprintVariant({
  scenario = 'IMPROVE',
  targetFiles = [],
  touchesSchemaOrApi = false,
  fileCount = null,
  message = '',
  changeSpec = null,
} = {}) {
  const sc = BLUEPRINT_SCENARIOS.includes(scenario) ? scenario : 'IMPROVE';
  if (sc === 'CREATE' || sc === 'UPGRADE') return 'full';

  const count = Number.isFinite(Number(fileCount))
    ? Number(fileCount)
    : (Array.isArray(targetFiles) ? targetFiles.length : 0);

  const targetsArr = Array.isArray(targetFiles) ? targetFiles : [];
  const hasDb = targetsArr.some((t) => fileRole(typeof t === 'string' ? t : t?.path) === 'database');
  const hasApi = targetsArr.some((t) => ['backend_entry', 'api'].includes(fileRole(typeof t === 'string' ? t : t?.path)));
  const hasUi = targetsArr.some((t) => ['ui_markup', 'ui_styles', 'ui_script'].includes(fileRole(typeof t === 'string' ? t : t?.path)));
  const multiLayer = Boolean(touchesSchemaOrApi || (hasDb && hasApi) || (hasApi && hasUi && count >= 4));

  if (sc === 'FIX') {
    return count <= 4 && !multiLayer ? 'light' : 'full';
  }
  if (sc === 'CHANGE_FEATURE') {
    if (changeSpec?.kind === 'data' || multiLayer || UPGRADE_RE.test(String(message || ''))) return 'full';
    return count <= 3 ? 'light' : 'full';
  }
  // IMPROVE
  if (count <= 3 && !multiLayer && !/\b(?:database|sqlite|schema|auth|login|api\s*endpoints?|multi[-\s]*page|full\s*stack)\b/i.test(String(message || ''))) {
    return 'light';
  }
  return 'full';
}

function buildApiContractEndpoints({ templateBlueprint, blueprintV1, changeSpec, scenario }) {
  const seen = new Set();
  const out = [];
  const pushEp = (method, p, purpose = '') => {
    const m = String(method || 'GET').toUpperCase();
    const epPath = String(p || '').trim();
    if (!epPath) return;
    const key = `${m} ${epPath}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ method: m, path: epPath, purpose: cleanStr(purpose || key, 140) });
  };

  for (const sig of (templateBlueprint?.routeSignatures || templateBlueprint?.routes || [])) {
    const parts = String(sig || '').trim().match(/^(GET|POST|PUT|PATCH|DELETE)\s+(\/\S+)/i);
    if (parts) pushEp(parts[1], parts[2], `Template route ${parts[2]}`);
  }
  for (const ep of (blueprintV1?.api || [])) {
    if (ep?.path) pushEp(ep.method || 'GET', ep.path, ep.summary || '');
  }
  if (out.length === 0 && (scenario === 'CREATE' || scenario === 'UPGRADE')) {
    pushEp('GET', '/health', 'SoloHost liveness probe');
  }
  if (changeSpec?.kind === 'data' && !out.some((e) => e.path.startsWith('/api/'))) {
    pushEp('GET', '/api/items', 'List persisted items');
    pushEp('POST', '/api/items', 'Create persisted item');
  }
  return out.slice(0, 24);
}

async function buildCoreFileDrafts({
  scenario = 'IMPROVE',
  variant = 'light',
  sourceDir = '',
  templateDir = '',
  templateBlueprint = null,
  blueprintV1 = null,
  changeSpec = null,
  targetFiles = [],
  aiDrafts = [],
  selectedElement = null,
  language = 'English',
  goal = '',
} = {}) {
  const inspectDir = templateDir || sourceDir || '';
  const maxDrafts = variant === 'light' ? 3 : 5;
  const normalizedAiDrafts = Array.isArray(aiDrafts) ? aiDrafts : [];
  const drafts = [];
  const seenPaths = new Set();

  // 1. Honor valid caller/AI core drafts first (never invent full app boilerplate; cap strictly)
  for (const ad of normalizedAiDrafts.slice(0, maxDrafts)) {
    const p = normPath(ad?.path || '');
    if (!p || seenPaths.has(p)) continue;
    const disk = await readFileHashAndText(inspectDir, p);
    const hasSearchReplace = typeof ad.search === 'string' && typeof ad.replace === 'string';
    const hasContent = typeof ad.content === 'string' && ad.content.trim().length > 0;
    const hashVerified = !ad.baseFileHash || ad.baseFileHash === disk.hash || disk.hash === 'NEW_FILE';
    if (!hasSearchReplace && !hasContent) continue;
    seenPaths.add(p);
    drafts.push({
      path: p,
      mode: hasSearchReplace ? 'patch_anchor' : (disk.exists ? 'modify_draft' : 'create_draft'),
      role: fileRole(p),
      baseFileHash: disk.hash,
      draftConfidence: hashVerified ? (Number(ad.draftConfidence) || 0.85) : 0.4,
      draftStatus: (hasSearchReplace || (hasContent && hashVerified)) ? 'ready_to_write' : 'needs_completion',
      ...(hasSearchReplace ? { search: ad.search.slice(0, 2000), replace: ad.replace.slice(0, 2000) } : {}),
      ...(hasContent ? { draftSnippetOrContent: ad.content.slice(0, 6000) } : {}),
      ...(ad.anchorHint ? { anchorHint: cleanStr(ad.anchorHint, 240) } : {}),
      ...(ad.contractsHint ? { contractsHint: cleanStr(ad.contractsHint, 320) } : {}),
      reason: cleanStr(ad.reason || 'AI Panel preliminary draft for core target file', 200),
    });
  }

  // 2. For light FIX / CHANGE_FEATURE / target files on disk: anchor exact files + hashes cleanly
  const prioritized = [...targetFiles]
    .sort((a, b) => {
      const score = (item) => {
        const r = item.role;
        if (changeSpec?.kind === 'theme' || changeSpec?.kind === 'font') {
          return r === 'ui_styles' ? 0 : (r === 'ui_markup' ? 1 : 2);
        }
        if (changeSpec?.kind === 'language') {
          return r === 'ui_script' ? 0 : (r === 'ui_markup' ? 1 : 2);
        }
        if (r === 'backend_entry' || r === 'api') return 0;
        if (r === 'ui_script' || r === 'ui_markup') return 1;
        return 2;
      };
      return score(a) - score(b);
    });

  for (const tgt of prioritized) {
    if (drafts.length >= maxDrafts) break;
    if (seenPaths.has(tgt.path)) continue;
    const disk = await readFileHashAndText(inspectDir, tgt.path);
    seenPaths.add(tgt.path);

    // Build focused, concrete anchor / micro-patch without regenerating entire files blindly
    let searchAnchor = null;
    let draftNote = '';
    if (disk.exists && disk.content != null) {
      const lines = disk.content.split(/\r?\n/);
      if (selectedElement?.id && disk.content.includes(selectedElement.id)) {
        const idx = lines.findIndex((ln) => ln.includes(selectedElement.id));
        if (idx >= 0) searchAnchor = lines.slice(Math.max(0, idx - 1), Math.min(lines.length, idx + 3)).join('\n').slice(0, 600);
      } else if (tgt.role === 'ui_styles' && changeSpec?.colorHint) {
        const rootIdx = lines.findIndex((ln) => /:root\s*\{/.test(ln));
        if (rootIdx >= 0) searchAnchor = lines.slice(rootIdx, Math.min(lines.length, rootIdx + 8)).join('\n').slice(0, 600);
      } else {
        searchAnchor = lines.slice(0, Math.min(lines.length, 16)).join('\n').slice(0, 600);
      }
      draftNote = `Anchored to live file (${lines.length}L, hash=${disk.hash}). Keep untouched logic; apply minimal diff.`;
    } else {
      draftNote = tgt.action === 'create'
        ? `New file skeleton needed for "${cleanStr(goal, 100)}" (${language}).`
        : 'Pending completion by Unified Agent with tool calling.';
    }

    // Never claim `ready_to_write` on heuristic placeholder if no exact patch/content exists;
    // mark `needs_completion` so P2 Unified Agent completes ONLY missing parts with hash verification.
    drafts.push({
      path: tgt.path,
      mode: disk.exists ? 'patch_anchor' : 'create_contract',
      role: tgt.role,
      baseFileHash: disk.hash,
      draftConfidence: disk.exists ? 0.8 : 0.65,
      draftStatus: 'needs_completion',
      ...(searchAnchor ? { anchorHint: searchAnchor } : {}),
      reason: draftNote,
      contractsHint: tgt.role === 'backend_entry' && blueprintV1?.api?.length
        ? `Endpoints: ${blueprintV1.api.slice(0, 6).map((a) => `${a.method} ${a.path}`).join(', ')}`
        : (tgt.role === 'ui_script' && templateBlueprint?.domIds?.length
          ? `DOM IDs: ${templateBlueprint.domIds.slice(0, 8).join(', ')}`
          : undefined),
    });
  }

  return drafts;
}

export async function buildImplementationBlueprint({
  scenario = null,
  variant = null,
  goal = '',
  language = 'English',
  sourceDir = '',
  templateDir = '',
  templateChoice = null,
  templateBlueprint = null,
  blueprintV1 = null,
  changeSpec = null,
  evidencePack = null,
  recon = null,
  selectedElement = null,
  aiDrafts = null,
  isNewApp = false,
  isUpgrade = false,
  isQuickFix = false,
  isRepair = false,
} = {}) {
  const resolvedScenario = inferBlueprintScenario({
    scenario,
    isNewApp,
    isUpgrade,
    isQuickFix,
    isRepair,
    changeSpec,
    selectedElement,
    message: goal,
  });

  // Collect grounded candidate target paths
  const rawPaths = [];
  const addPath = (p, action = 'modify', reason = '') => {
    const clean = normPath(typeof p === 'string' ? p : p?.path);
    if (!clean || clean === '**/*') return;
    if (!rawPaths.some((x) => x.path === clean)) {
      rawPaths.push({
        path: clean,
        action: p?.create ? 'create' : action,
        role: fileRole(clean),
        reason: cleanStr(reason || p?.why || p?.howToEdit || '', 160),
      });
    }
  };

  for (const t of (evidencePack?.targets || [])) addPath(t, 'modify', t?.why || 'Evidence Pack target');
  for (const m of (templateBlueprint?.keepModifyAdd?.modify || [])) addPath(m, 'modify', 'Template customize');
  for (const a of (templateBlueprint?.keepModifyAdd?.add || [])) addPath(a, 'create', 'Template addition');
  for (const c of (changeSpec?.targets || [])) addPath(c, 'modify', `ChangeSpec (${changeSpec.kind})`);
  for (const f of (recon?.knownFiles || [])) {
    if (rawPaths.length >= 6) break;
    if (/^(?:package\.json|server\.js|src\/server\.js|public\/index\.html|public\/app\.js|public\/styles?\.css)$/i.test(normPath(f))) {
      addPath(f, 'modify', 'Core workspace entry');
    }
  }
  for (const f of (templateBlueprint?.knownFiles || [])) {
    if (rawPaths.length >= 6) break;
    if (/^(?:package\.json|server\.js|src\/server\.js|public\/index\.html|public\/app\.js|public\/styles?\.css)$/i.test(normPath(f))) {
      addPath(f, templateBlueprint?.keepModifyAdd?.keep?.includes(f) ? 'keep' : 'modify', 'Template core file');
    }
  }
  if (!rawPaths.length) {
    if (resolvedScenario === 'CREATE') {
      addPath('package.json', 'create', 'Runtime package manifest');
      addPath('src/server.js', 'create', 'HTTP server + API + SQLite');
      addPath('public/index.html', 'create', 'Primary responsive UI');
      addPath('public/app.js', 'create', 'Client interaction & i18n wiring');
      addPath('public/styles.css', 'create', 'Responsive design styles');
    } else {
      addPath('public/app.js', 'modify', 'Default interactive client target');
      addPath('public/index.html', 'modify', 'Default UI markup target');
    }
  }

  const targetPathsTrimmed = rawPaths.slice(0, 8);
  const resolvedVariant = BLUEPRINT_VARIANTS.includes(variant)
    ? variant
    : selectBlueprintVariant({
        scenario: resolvedScenario,
        targetFiles: targetPathsTrimmed,
        touchesSchemaOrApi: Boolean(blueprintV1?.entities?.length && resolvedScenario === 'UPGRADE') || changeSpec?.kind === 'data',
        message: goal,
        changeSpec,
      });

  const inspectDir = templateDir || sourceDir || '';
  const targetFiles = await Promise.all(targetPathsTrimmed.map(async (item) => {
    const hashFromTpl = templateBlueprint?.fileHashes?.[item.path];
    if (hashFromTpl) {
      return { ...item, baseFileHash: hashFromTpl };
    }
    const disk = await readFileHashAndText(inspectDir, item.path);
    return {
      ...item,
      action: disk.exists ? item.action : (item.action === 'keep' ? 'keep' : 'create'),
      baseFileHash: disk.hash,
    };
  }));

  const fileDraftsOrPatches = await buildCoreFileDrafts({
    scenario: resolvedScenario,
    variant: resolvedVariant,
    sourceDir,
    templateDir,
    templateBlueprint,
    blueprintV1,
    changeSpec,
    targetFiles,
    aiDrafts,
    selectedElement,
    language,
    goal,
  });

  const dbTables = [
    ...(templateBlueprint?.dbTables || templateBlueprint?.entities || []),
    ...((blueprintV1?.entities || []).map((e) => e?.name || e).filter(Boolean)),
  ];
  const uniqueTables = [...new Set(dbTables.map(String).filter(Boolean))].slice(0, 14);
  const apiEndpoints = buildApiContractEndpoints({ templateBlueprint, blueprintV1, changeSpec, scenario: resolvedScenario });
  const domIds = [
    ...(templateBlueprint?.domIds || []),
    ...(templateBlueprint?.uiSections || []),
    ...(selectedElement?.id ? [`#${selectedElement.id}`] : []),
  ];
  const uniqueDomIds = [...new Set(domIds.map(String).filter(Boolean))].slice(0, 24);

  const isMultiLang = isMultiLangRequest(goal) || changeSpec?.kind === 'language' || (blueprintV1?.languages?.length || 0) > 1;
  const computedSourceHash = evidencePack?.sourceHash
    || recon?.sourceHash
    || shortHash(JSON.stringify(targetFiles.map((t) => `${t.path}:${t.baseFileHash}`)));

  const readyCount = fileDraftsOrPatches.filter((d) => d.draftStatus === 'ready_to_write').length;
  const bp = {
    blueprintVersion: IMPLEMENTATION_BLUEPRINT_VERSION,
    variant: resolvedVariant,
    scenario: resolvedScenario,
    goal: cleanStr(goal, 600),
    sourceHash: computedSourceHash,
    templateBase: templateChoice?.templateId && !templateChoice.useMinimalShell
      ? {
          templateId: templateChoice.templateId,
          templateName: templateChoice.templateName || templateChoice.templateId,
          mode: templateBlueprint?.mode || 'snapshot-fallback',
          keep: (templateBlueprint?.keepModifyAdd?.keep || []).slice(0, 10),
          modify: (templateBlueprint?.keepModifyAdd?.modify || []).slice(0, 10),
          add: (templateBlueprint?.keepModifyAdd?.add || []).slice(0, 8),
          routeSignatures: (templateBlueprint?.routeSignatures || templateBlueprint?.routes || []).slice(0, 16),
          domIds: uniqueDomIds,
          dbTables: uniqueTables,
        }
      : {
          templateId: null,
          mode: resolvedScenario === 'CREATE' ? 'minimal-shell' : 'existing-workspace',
          keep: [],
          modify: targetFiles.filter((t) => t.action === 'modify').map((t) => t.path),
          add: targetFiles.filter((t) => t.action === 'create').map((t) => t.path),
          routeSignatures: apiEndpoints.map((e) => `${e.method} ${e.path}`).slice(0, 16),
          domIds: uniqueDomIds,
          dbTables: uniqueTables,
        },
    targetFiles,
    dataAndSchemaContracts: {
      engine: uniqueTables.length || resolvedScenario === 'CREATE' ? 'node:sqlite' : 'preserve',
      dataVolume: '/data',
      tables: uniqueTables,
      entities: (blueprintV1?.entities || []).slice(0, 8).map((e) => ({
        name: e.name,
        label: e.label,
        fields: (e.fields || []).slice(0, 10).map((f) => ({ name: f.name, type: f.type, required: Boolean(f.required) })),
      })),
      migrationsNeeded: resolvedScenario === 'UPGRADE' || changeSpec?.kind === 'data',
    },
    apiContracts: {
      portBinding: '0.0.0.0:PORT',
      healthEndpoint: '/health',
      solohostRequired: true,
      endpoints: apiEndpoints,
    },
    uiAndI18nContracts: {
      userLanguage: String(language || 'English'),
      multilingualUi: Boolean(isMultiLang || resolvedScenario === 'CREATE'),
      replyInUserLanguage: true,
      themePreset: blueprintV1?.designPreset || changeSpec?.colorHint?.name || 'preserve',
      selectedElement: selectedElement ? { id: selectedElement.id || null, selector: selectedElement.selector || null } : null,
      domIds: uniqueDomIds,
      screens: (blueprintV1?.screens || []).slice(0, 8).map((s) => ({ id: s.id, title: s.title })),
    },
    fileDraftsOrPatches,
    draftCoverage: {
      readyCount,
      needsCompletionCount: Math.max(0, targetFiles.length - readyCount),
      totalTargets: targetFiles.length,
    },
    verificationContract: {
      forbidUnverifiedPass: true,
      allowedVerdicts: ['PASS', 'FAIL', 'NOT_VERIFIED'],
      checks: [
        'static_syntax',
        'automated_tests',
        ...(resolvedVariant === 'full' || apiEndpoints.length ? ['runtime_health', 'api_roundtrip'] : []),
        ...(changeSpec?.checks?.map((c) => c.id) || []),
        'solohost_lint',
      ].filter((v, i, arr) => v && arr.indexOf(v) === i),
      acceptanceProbes: (evidencePack?.acceptanceProbes || []).slice(0, 6),
    },
    createdAt: new Date().toISOString(),
  };

  bp.blueprintHash = shortHash(JSON.stringify({
    blueprintVersion: bp.blueprintVersion,
    variant: bp.variant,
    scenario: bp.scenario,
    sourceHash: bp.sourceHash,
    targetFiles: bp.targetFiles,
    dataAndSchemaContracts: bp.dataAndSchemaContracts,
    apiContracts: bp.apiContracts,
    fileDraftsOrPatches: bp.fileDraftsOrPatches,
  }));

  return bp;
}

/** Rough structure check so "raw source" drafts are not empty stubs that crash at runtime. */
export function assessDraftStructure(draft = {}) {
  const path = String(draft?.path || '');
  const content = typeof draft?.draftSnippetOrContent === 'string'
    ? draft.draftSnippetOrContent
    : (typeof draft?.content === 'string' ? draft.content : '');
  const search = typeof draft?.search === 'string' ? draft.search : '';
  const replace = typeof draft?.replace === 'string' ? draft.replace : '';
  const mode = String(draft?.mode || '');
  const issues = [];
  const isPatch = mode === 'patch_anchor' || (Boolean(search.trim()) && typeof draft?.replace === 'string');
  const body = isPatch ? replace : content;
  if (!path) issues.push('missing_path');
  if (isPatch) {
    if (!search.trim()) issues.push('empty_search');
    if (String(replace).length === 0) issues.push('empty_replace');
  } else if (!String(content).trim() || String(content).trim().length < 24) {
    issues.push('content_too_short');
  }
  if (body) {
    const open = (body.match(/\{/g) || []).length;
    const close = (body.match(/\}/g) || []).length;
    if (Math.abs(open - close) > 2 && /\.(?:js|mjs|cjs|ts|tsx|jsx)$/i.test(path)) {
      issues.push('unbalanced_braces');
    }
    // Obvious placeholder stubs
    if (/(?:TODO implement|NotImplemented|pass\s*;\s*$|throw new Error\(['"]not implemented)/i.test(body) && body.length < 200) {
      issues.push('placeholder_stub');
    }
  }
  return { ok: issues.length === 0, issues, path, ready: draft?.draftStatus === 'ready_to_write' };
}

export function validateImplementationBlueprint(bp) {
  if (!bp || typeof bp !== 'object') {
    return { ok: false, isComplete: false, needsTargetedFill: true, missingFields: ['blueprint'], incompleteTargets: [], structureIssues: [] };
  }
  const missingFields = [];
  if (bp.blueprintVersion !== IMPLEMENTATION_BLUEPRINT_VERSION) missingFields.push('blueprintVersion');
  if (!BLUEPRINT_VARIANTS.includes(bp.variant)) missingFields.push('variant');
  if (!BLUEPRINT_SCENARIOS.includes(bp.scenario)) missingFields.push('scenario');
  if (!bp.sourceHash) missingFields.push('sourceHash');
  if (!bp.templateBase) missingFields.push('templateBase');
  if (!Array.isArray(bp.targetFiles) || bp.targetFiles.length === 0) missingFields.push('targetFiles');
  if (!bp.dataAndSchemaContracts) missingFields.push('dataAndSchemaContracts');
  if (!bp.apiContracts) missingFields.push('apiContracts');
  if (!bp.uiAndI18nContracts || bp.uiAndI18nContracts.replyInUserLanguage !== true) missingFields.push('uiAndI18nContracts');
  if (!Array.isArray(bp.fileDraftsOrPatches)) missingFields.push('fileDraftsOrPatches');
  if (!bp.verificationContract || bp.verificationContract.forbidUnverifiedPass !== true) missingFields.push('verificationContract');

  const drafts = Array.isArray(bp.fileDraftsOrPatches) ? bp.fileDraftsOrPatches : [];
  const incompleteTargets = drafts
    .filter((d) => d?.draftStatus !== 'ready_to_write')
    .map((d) => d.path)
    .filter(Boolean);

  // Require at least one structured ready draft (raw source or patch anchor) — prevents plan-only vapor.
  const structureIssues = [];
  const readyDrafts = drafts.filter((d) => d?.draftStatus === 'ready_to_write');
  if (drafts.length === 0) {
    missingFields.push('fileDraftsOrPatches:empty');
  } else if (readyDrafts.length === 0) {
    missingFields.push('fileDraftsOrPatches:no_ready_draft');
  }
  for (const d of readyDrafts) {
    const assessed = assessDraftStructure(d);
    if (!assessed.ok) {
      structureIssues.push({ path: assessed.path, issues: assessed.issues });
      if (assessed.path) incompleteTargets.push(assessed.path);
    }
  }

  const hasStructureProblems = structureIssues.length > 0;
  return {
    ok: missingFields.length === 0 && !hasStructureProblems,
    isComplete: missingFields.length === 0 && incompleteTargets.length === 0 && !hasStructureProblems,
    needsTargetedFill: missingFields.length > 0 || incompleteTargets.length > 0 || hasStructureProblems,
    missingFields,
    incompleteTargets: [...new Set(incompleteTargets)],
    structureIssues,
    readyDraftCount: readyDrafts.length,
  };
}

export function summarizeImplementationBlueprintForPlan(bp = null, language = 'English') {
  if (!bp || typeof bp !== 'object') return null;
  const vi = String(language || '').toLowerCase().includes('viet') || String(language || '').toLowerCase() === 'vi';
  return {
    blueprintVersion: bp.blueprintVersion,
    blueprintHash: bp.blueprintHash,
    variant: bp.variant,
    scenario: bp.scenario,
    templateId: bp.templateBase?.templateId || null,
    targetCount: Array.isArray(bp.targetFiles) ? bp.targetFiles.length : 0,
    targets: (bp.targetFiles || []).slice(0, 8).map((t) => `${t.action}:${t.path}`),
    coreDraftsCount: Array.isArray(bp.fileDraftsOrPatches) ? bp.fileDraftsOrPatches.length : 0,
    readyDraftsCount: Number(bp.draftCoverage?.readyCount || 0),
    forbidUnverifiedPass: Boolean(bp.verificationContract?.forbidUnverifiedPass),
    label: vi
      ? `Blueprint ${bp.variant === 'full' ? 'Đầy đủ (Full)' : 'Nhẹ (Light)'} • ${bp.scenario}`
      : `Blueprint (${bp.variant}) • ${bp.scenario}`,
  };
}

export default {
  IMPLEMENTATION_BLUEPRINT_VERSION,
  BLUEPRINT_SCENARIOS,
  BLUEPRINT_VARIANTS,
  inferBlueprintScenario,
  selectBlueprintVariant,
  buildImplementationBlueprint,
  validateImplementationBlueprint,
  summarizeImplementationBlueprintForPlan,
};
