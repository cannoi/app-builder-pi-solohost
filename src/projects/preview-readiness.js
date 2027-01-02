/**
 * Shared Preview Readiness Gate (v1.57.0).
 * Ensures the Builder Preview pane never masquerades an untouched starter template
 * or unverified broken build as a completed live app preview.
 */
import fs from 'node:fs';
import path from 'node:path';

function safeExistsSync(filePath) {
  return typeof filePath === 'string' && filePath.length > 0 && fs.existsSync(filePath);
}

function readJsonSafe(filePath) {
  try {
    if (!safeExistsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8');
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export function computeProjectPreviewReadiness(project, { projects = null } = {}) {
  if (!project || !project.slug) {
    return {
      previewReady: false,
      previewStatus: 'empty',
      appCustomized: false,
      originalTemplateUntouched: false,
      templateBaselineOnly: false,
      buildVerified: false,
      hasSourceFiles: false,
      previewReason: 'no_project',
    };
  }

  let sourceDir = '';
  let projectDir = '';
  try {
    sourceDir = projects?.sourceDir ? projects.sourceDir(project.slug) : '';
    projectDir = projects?.projectDir ? projects.projectDir(project) : '';
  } catch {
    sourceDir = '';
    projectDir = '';
  }

  const metaDir = projectDir ? path.join(projectDir, 'metadata') : '';
  const tplMeta = sourceDir ? readJsonSafe(path.join(sourceDir, '.builder-template.json')) : null;
  const testPlan = metaDir ? readJsonSafe(path.join(metaDir, 'test-plan.json')) : null;
  const runtimeMeta = metaDir ? readJsonSafe(path.join(metaDir, 'runtime.json')) : null;
  const checklistPath = metaDir ? path.join(metaDir, 'product-checklist.json') : '';
  const checklist = metaDir ? readJsonSafe(checklistPath) : null;

  const pStatus = String(project.status || '').toUpperCase();
  const hasEntryFile = Boolean(
    sourceDir && [
      'public/index.html',
      'index.html',
      'src/public/index.html',
      'src/server.js',
      'server.js',
      'app.js',
      'app.py',
      'main.py',
      'package.json',
    ].some((rel) => safeExistsSync(path.join(sourceDir, rel))),
  );
  const hasSourceFiles = hasEntryFile && !['NEW', 'DRAFT', 'EMPTY'].includes(pStatus);

  // Detect stale checklist cache and perform a fast deterministic domain-CRUD check on disk.
  const readTextSafe = (p) => { try { return safeExistsSync(p) ? fs.readFileSync(p, 'utf8') : ''; } catch { return ''; } };
  const mtimeSafe = (p) => { try { return safeExistsSync(p) ? fs.statSync(p).mtimeMs : 0; } catch { return 0; } };
  const serverFile = sourceDir ? ['src/server.js', 'server.js', 'src/app.js', 'app.js'].map((r) => path.join(sourceDir, r)).find((p) => safeExistsSync(p)) || '' : '';
  const dbFile = sourceDir ? ['src/database.js', 'src/db.js', 'database.js', 'db.js'].map((r) => path.join(sourceDir, r)).find((p) => safeExistsSync(p)) || '' : '';
  const htmlFile = sourceDir ? ['public/index.html', 'index.html'].map((r) => path.join(sourceDir, r)).find((p) => safeExistsSync(p)) || '' : '';
  const checklistMtime = mtimeSafe(checklistPath);
  const latestCoreMtime = Math.max(mtimeSafe(serverFile), mtimeSafe(dbFile), mtimeSafe(htmlFile));
  const checklistStale = Boolean(hasSourceFiles && (!checklist || (latestCoreMtime > 0 && checklistMtime < latestCoreMtime)));

  let backendIssue = '';
  if (hasSourceFiles && serverFile) {
    const serverText = readTextSafe(serverFile);
    const dbText = dbFile ? readTextSafe(dbFile) : '';
    const routeMatches = [...serverText.matchAll(/\bapp\.(?:get|post|put|patch|delete)\s*\(\s*['"](\/api\/[^'"]+)['"]/gi)].map((m) => m[1]);
    const nonGenericRoutes = routeMatches.filter((r) => !/^\/api\/(?:items|:entity|meta|health|design-preset|auth|backup|restore)(?:\/|$)/i.test(r));
    const hasMutatingDomainRoute = [...serverText.matchAll(/\bapp\.(?:post|put|patch|delete)\s*\(\s*['"](\/api\/[^'"]+)['"]/gi)]
      .some((m) => !/^\/api\/(?:items|:entity|auth|backup|restore)(?:\/|$)/i.test(m[1]));
    const domainTables = [...dbText.matchAll(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?[`"']?([a-zA-Z_][a-zA-Z0-9_]*)[`"']?/gi)]
      .map((m) => m[1].toLowerCase())
      .filter((t) => /^(?:watering|harvest|orders?|bookings?|appointments?|schedules?|expenses?|invoices?|inventory|patients?|workouts?|habits?|recipes?|journal|logs?)/.test(t));
    const asksDomainCrud = domainTables.length > 0
      || /\b(watering|harvest|journal|garden|farm|booking|appointment|schedule|clinic|patient|expense|ledger|invoice|inventory|warehouse|recipe|workout|habit|classroom|student)\b/i.test(`${project.slug || ''} ${project.name || ''}`);
    if (routeMatches.length > 0 && asksDomainCrud) {
      if (nonGenericRoutes.length === 0) backendIssue = 'generic_api_only';
      else if (!hasMutatingDomainRoute) backendIssue = 'domain_crud_routes_missing';
    }
  }

  const staticStatus = String(testPlan?.static?.status || testPlan?.staticResult?.status || '').toLowerCase();
  const runtimeStatus = String(runtimeMeta?.status || testPlan?.runtime?.status || '').toLowerCase();
  const checklistIssues = Array.isArray(checklist?.issues) ? checklist.issues : [];
  if (!backendIssue && (checklistIssues.includes('generic_api_only') || checklistIssues.includes('domain_crud_routes_missing'))) {
    backendIssue = checklistIssues.includes('generic_api_only') ? 'generic_api_only' : 'domain_crud_routes_missing';
  }

  const originalTemplateUntouched = Boolean(
    tplMeta && tplMeta.originalTemplateUntouched === true && tplMeta.appCustomized !== true,
  );
  const starterCopyStillPresent = checklistIssues.some((iss) => (
    iss === 'template_untouched'
    || iss === 'demo_hardcoded_menu'
    || iss === 'ui_raw_template_leftovers'
  ));
  const templateBaselineOnly = Boolean(
    originalTemplateUntouched
    || (tplMeta && checklist?.tier === 'TEMPLATE_BASELINE_ONLY' && (tplMeta.appCustomized !== true || starterCopyStillPresent)),
  );
  const appCustomized = Boolean(
    hasSourceFiles
    && !originalTemplateUntouched
    && !starterCopyStillPresent
    && (!tplMeta || tplMeta.appCustomized === true || tplMeta.originalTemplateUntouched === false),
  );

  const checklistFailed = Boolean(
    checklist
    && checklist.ok === false
    && !checklistStale
    && (
      checklistIssues.includes('ui_unprofessional_bare')
      || checklistIssues.includes('product_too_thin')
      || checklistIssues.includes('minimal_shell')
      || Number(checklist.score || 0) < 60
    ),
  );
  const missingWebUi = Boolean(hasSourceFiles && serverFile && !htmlFile && checklist?.metrics?.htmlChars === 0);

  const buildFailed = Boolean(
    staticStatus === 'failed'
    || runtimeStatus === 'failed'
    || pStatus === 'FAILED',
  );
  const buildVerified = Boolean(
    hasSourceFiles
    && !buildFailed
    && !checklistFailed
    && !missingWebUi
    && (
      staticStatus === 'passed'
      || runtimeStatus === 'passed'
      || ['READY', 'WAITING_APPROVAL', 'RUNNING', 'DEPLOYED', 'LIVE'].includes(pStatus)
    ),
  );

  let previewStatus = 'empty';
  let previewReason = '';
  if (!hasSourceFiles) {
    previewStatus = 'empty';
    previewReason = 'no_source_files';
  } else if (buildFailed) {
    previewStatus = 'build_failed';
    previewReason = staticStatus === 'failed' ? 'static_failed' : (runtimeStatus === 'failed' ? 'runtime_failed' : 'project_failed');
  } else if (!appCustomized || templateBaselineOnly) {
    previewStatus = ['BUILDING', 'CREATING', 'TESTING', 'REPAIRING'].includes(pStatus)
      ? 'building'
      : 'uncustomized_template';
    previewReason = 'template_not_customized';
  } else if (missingWebUi || checklistFailed) {
    previewStatus = 'incomplete_ui';
    previewReason = missingWebUi ? 'missing_frontend_html' : (checklistIssues[0] || 'product_checklist_failed');
  } else if (backendIssue) {
    previewStatus = 'incomplete_backend';
    previewReason = backendIssue;
  } else if (!buildVerified) {
    previewStatus = 'building';
    previewReason = 'awaiting_verified_build';
  } else {
    previewStatus = 'ready';
    previewReason = 'customized_and_verified';
  }

  return {
    previewReady: previewStatus === 'ready',
    previewStatus,
    appCustomized,
    originalTemplateUntouched,
    templateBaselineOnly,
    buildVerified,
    hasSourceFiles,
    checklistStale,
    previewReason,
  };
}
