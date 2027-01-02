/**
 * Independent Product QA — does not trust Builder "job finished" messages.
 * Static + metadata only here; runtime evidence must be supplied by caller.
 * v1.51.0: synced with contextual AI domain classifier (single cached classification shared with traceability.js).
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { evaluateProductDepth } from '../jobs/product-checklist.js';
import { analyzeBackendFoundation } from './backend-foundation.js';
import { inferRequirementsWithAi, traceRequirementsAgainstSource, mergeBlueprintRequirements } from './traceability.js';
import { evaluateProductAcceptance, deriveLifecycle } from './product-lifecycle.js';
import { axesFromEvidence, computeProductQualityScore } from './product-score.js';
import { probeRuntime } from './runtime-probe.js';

async function readText(root, rel) {
  try {
    return await fs.readFile(path.join(root, rel), 'utf8');
  } catch {
    return '';
  }
}

async function loadMeta(sourceDir) {
  try {
    return JSON.parse(await readText(sourceDir, '.builder-template.json'));
  } catch {
    return null;
  }
}

/**
 * Run independent static product QA on a project source tree.
 */
export async function runIndependentProductQa(sourceDir, {
  idea = '',
  name = '',
  runtimeOk = null,
  solohostOk = null,
  criticalSecurity = 0,
  language = 'en',
  runProbe = false,
  ai = null,
  domain = null,
  projectId = null,
} = {}) {
  const meta = await loadMeta(sourceDir);
  const ideaText = idea || meta?.idea || '';
  const explicitDom = domain && !['generic', 'utility'].includes(String(domain).toLowerCase()) ? domain : '';
  const metaDom = (meta?.domain && meta?.domainSource !== 'local-fallback' && !['generic', 'utility'].includes(String(meta.domain).toLowerCase()))
    ? meta.domain
    : '';
  let cachedDomain = explicitDom || metaDom || '';
  if (!cachedDomain) {
    try {
      const reqMeta = JSON.parse(await fs.readFile(path.resolve(sourceDir, '..', 'metadata', 'requirements.json'), 'utf8'));
      if (
        reqMeta?.domain
        && reqMeta.domainSource !== 'local-fallback'
        && reqMeta.source !== 'local-defaults'
        && !['generic', 'utility'].includes(String(reqMeta.domain).toLowerCase())
      ) {
        cachedDomain = reqMeta.domain;
      }
    } catch { /* optional sibling metadata */ }
  }

  let matrix = await inferRequirementsWithAi(ideaText, {
    language,
    ai,
    domain: cachedDomain,
    sourceDir,
    projectId,
  });

  const depth = await evaluateProductDepth(sourceDir, { name, idea: ideaText, meta, domain: matrix.domain });
  let backendFoundation = null;
  try {
    backendFoundation = await analyzeBackendFoundation(sourceDir, { idea: ideaText });
    if (backendFoundation?.issues?.length) {
      depth.issues = [...new Set([...(depth.issues || []), ...backendFoundation.issues])];
      if (backendFoundation.issues.includes('data_in_memory_only') || backendFoundation.issues.includes('commerce_no_durable_store')) {
        depth.ok = false;
      }
      if (backendFoundation.issues.includes('order_total_not_server_side')) depth.ok = false;
    }
  } catch { /* non-fatal */ }

  let runtimeProbe = null;
  let resolvedRuntimeOk = runtimeOk;
  if (runProbe && runtimeOk == null) {
    try {
      runtimeProbe = await probeRuntime(sourceDir, { idea: ideaText });
      if (runtimeProbe.status === 'PASSED') resolvedRuntimeOk = true;
      else if (runtimeProbe.status === 'FAILED') resolvedRuntimeOk = false;
      // NOT_TESTED / BLOCKED keep null
    } catch (err) {
      runtimeProbe = { status: 'NOT_TESTED', summary: String(err?.message || err).slice(0, 160) };
    }
  }
  const server = (await readText(sourceDir, 'src/server.js')) || (await readText(sourceDir, 'server.js'));
  const html = (await readText(sourceDir, 'public/index.html')) || (await readText(sourceDir, 'index.html'));
  const appJs = (await readText(sourceDir, 'public/app.js')) || (await readText(sourceDir, 'app.js'));
  const pkg = await readText(sourceDir, 'package.json');

  try {
    const bpRaw = await readText(sourceDir, '.solohost/blueprint.json') || await readText(sourceDir, 'blueprint.json');
    if (bpRaw) matrix = mergeBlueprintRequirements(matrix, JSON.parse(bpRaw));
  } catch { /* optional blueprint */ }
  const trace = traceRequirementsAgainstSource(matrix, {
    server,
    html,
    pkg,
    meta,
    appJs,
    runtimeOk: resolvedRuntimeOk,
  });

  const demoShell = Boolean(
    depth.tier === 'TEMPLATE_BASELINE_ONLY'
    || (depth.issues || []).some((i) => [
      'template_untouched', 'demo_hardcoded_menu', 'data_in_memory_only',
      'domain_not_customized', 'commerce_no_persistence', 'commerce_no_durable_store',
      'order_total_not_server_side', 'template_package_name',
    ].includes(i)),
  );

  // Infer SoloHost file presence if not provided
  let solohost = solohostOk;
  if (solohost == null) {
    const hasCompose = Boolean(await readText(sourceDir, 'docker-compose.yml'));
    const hasDocker = Boolean(await readText(sourceDir, 'Dockerfile'));
    const hasCfg = Boolean(await readText(sourceDir, 'config_options.yml'));
    solohost = hasCompose && hasDocker && hasCfg;
  }

  const acceptance = evaluateProductAcceptance({
    depthOk: depth.ok === true,
    demoShell,
    coreRequirementsCovered: trace.coreCoveredStatically && !demoShell,
    runtimeValidated: resolvedRuntimeOk,
    solohostOk: solohost === true,
    criticalSecurity,
  });

  const axes = axesFromEvidence({
    depth,
    trace,
    solohostOk: solohost === true,
    runtimeOk: resolvedRuntimeOk,
    criticalSecurity,
  });
  const score = computeProductQualityScore(axes, {
    demoShell,
    coreFailed: trace.coreFailed,
    criticalSecurity,
    depthOk: depth.ok,
  });

  const lifecycle = deriveLifecycle({
    hasRequirements: true,
    hasBlueprint: false,
    hasPlan: false,
    codeGenerated: true,
    buildOk: depth.metrics?.routes >= 1 || depth.metrics?.interactive >= 1,
    runtimeOk: resolvedRuntimeOk === true,
    functionalOk: acceptance.accepted,
    productQaOk: acceptance.accepted,
    solohostOk: solohost === true,
    productAccepted: acceptance.accepted,
  });

  return {
    schemaVersion: 1,
    idea: ideaText.slice(0, 500),
    domain: matrix.domain,
    domainSource: matrix.domainSource,
    depth,
    runtimeProbe,
    runtimeOk: resolvedRuntimeOk,
    requirements: matrix,
    trace,
    demoShell,
    backendFoundation,
    acceptance,
    score,
    lifecycle,
    /** Explicit: job/build finished is not product finished */
    buildSuccessNotProductSuccess: true,
    summary: [
      acceptance.summary,
      score.summary,
      trace.summary,
      `Lifecycle: ${lifecycle.current || 'none'}`,
    ].join(' '),
  };
}

export default { runIndependentProductQa };
