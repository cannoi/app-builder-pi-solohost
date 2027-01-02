/**
 * Pre-Plan Recon helper (P9):
 * Uses P1+P2 read tools BEFORE planning to gather a 12K–18K character,
 * evidence-grounded Project Brief with real fileCount, entry/served resolution,
 * top-ranked files + windowed snippets, CSS/JS outlines, and latest tests.
 */
import { GENERAL_PROJECT_KEY } from './memory.js';
import { redactText, capText } from './redact.js';
import {
  buildProjectModel,
  isProjectModelStale,
  refreshProjectModel,
  analyzeImpact,
  rankRelevantFiles,
  buildProjectIntelligenceBrief,
} from '../agent/project-model.js';
import {
  extractRuntimeArchitectureSignals,
  traceExecutionFlow,
  buildProjectIntelligenceMap,
  updateProjectIntelligenceMapIncremental,
  formatIntelligenceMapSummary,
  INTELLIGENCE_MAP_FILE,
} from './diagnosis.js';
import { classifyEvidenceItem, summarizeEvidenceConfidence } from './adaptive-planning.js';

const MAX_RECON_CACHE = 32;
const reconCache = new Map();

export function clearReconCache(projectKey = null) {
  if (!projectKey) {
    reconCache.clear();
    return;
  }
  const prefix = `${projectKey}::`;
  for (const k of [...reconCache.keys()]) {
    if (k.startsWith(prefix)) reconCache.delete(k);
  }
}

export async function runPrePlanRecon({
  tools = null,
  projects = null,
  memory = null,
  projectKey = GENERAL_PROJECT_KEY,
  goal = '',
  evidenceLedger = [],
  targetCharBudget = 16000,
  force = false,
} = {}) {
  if (!tools || !projectKey || projectKey === GENERAL_PROJECT_KEY) {
    return {
      projectBrief: '',
      knownFiles: [],
      stats: null,
      relevantFiles: [],
      servedAssets: [],
      projectModel: null,
      impact: null,
      relevantMemory: null,
      evidenceRefs: Array.isArray(evidenceLedger) ? evidenceLedger : [],
      sourceHash: null,
    };
  }

  const opts = { boundProjectKey: projectKey };
  const query = String(goal || 'application architecture routes UI styles tests').trim();

  // Fast sourceHash cache hit check: avoid full workspace rescan when files are unchanged
  const statsRes = await tools.run('project_stats', { projectId: projectKey }, opts).catch(() => null);
  const earlyHash = statsRes?.sourceHash || null;
  const cacheKey = earlyHash ? `${projectKey}::${earlyHash}::${targetCharBudget}::${query.slice(0, 120)}` : null;
  if (!force && cacheKey && reconCache.has(cacheKey) && (!Array.isArray(evidenceLedger) || !evidenceLedger.length)) {
    return { ...reconCache.get(cacheKey), cacheHit: true };
  }

  const [proj, relevantRes, jobsRes, diagRes, advRes, testRes, previewLogsRes, browserChecksRes, backendContractRes, chatHistRes] = await Promise.all([
    tools.run('get_project', { projectId: projectKey }, opts).catch(() => null),
    tools.run('find_relevant_files', { projectId: projectKey, query, mode: 'improve', limit: 16 }, opts).catch(() => null),
    tools.run('get_jobs', { projectId: projectKey }, opts).catch(() => null),
    tools.run('get_diagnosis', { projectId: projectKey }, opts).catch(() => null),
    tools.run('get_advisor', { projectId: projectKey }, opts).catch(() => null),
    tools.run('get_test_results', { projectId: projectKey, limit: 3 }, opts).catch(() => null),
    tools.run('get_preview_logs', { projectId: projectKey, tail: 50 }, opts).catch(() => null),
    tools.run('get_browser_checks', { projectId: projectKey, last: 1 }, opts).catch(() => null),
    tools.run('check_backend_contract', { projectId: projectKey }, opts).catch(() => null),
    tools.run('get_chat_history', { projectId: projectKey, limit: 6 }, opts).catch(() => null),
  ]);

  // Always get full path inventory cleanly (up to 1200 paths with explicit truncation metadata)
  const treeRes = await tools.run('tree', { projectId: projectKey, limit: 1200 }, opts).catch(() => null);
  let knownFiles = Array.isArray(treeRes?.files) ? treeRes.files.filter((f) => !f.endsWith('/')) : [];

  // Load cached Project Intelligence model (zero-AI static graph) and refresh incrementally when stale
  let projectModel = null;
  let projRecord = null;
  let reconSrcDir = '';
  let runtimeSignals = null;
  let modelDelta = null;
  const flowTraces = [];
  if (projects?.get) {
    try {
      projRecord = projects.get(projectKey);
      if (projRecord && typeof projects.sourceDir === 'function') {
        reconSrcDir = projects.sourceDir(projRecord.slug);
        const cacheDir = typeof projects.projectDir === 'function'
          ? `${projects.projectDir(projRecord)}/metadata`
          : undefined;
        projectModel = await buildProjectModel(reconSrcDir, { cacheDir, force }).catch(() => null);
        if (projectModel && !force) {
          const staleCheck = await isProjectModelStale(reconSrcDir, projectModel).catch(() => ({ stale: false }));
          if (staleCheck?.stale) {
            modelDelta = [...(staleCheck.added || []), ...(staleCheck.modified || []), ...(staleCheck.removed || [])];
            projectModel = await refreshProjectModel(reconSrcDir, projectModel, { cacheDir }).catch(() => projectModel);
          }
        }
        if (projectModel) {
          runtimeSignals = await extractRuntimeArchitectureSignals(reconSrcDir, projectModel).catch(() => null);
          const apiMatch = query.match(/\/api\/[A-Za-z0-9_/:.-]+/) || null;
          const fallbackRoute = projectModel?.routes?.server?.[0]?.path || '';
          const traceSeed = apiMatch?.[0] || fallbackRoute || query.slice(0, 80);
          if (traceSeed) {
            const tr = await traceExecutionFlow(reconSrcDir, { entry: traceSeed, query, model: projectModel, maxDepth: 4 }).catch(() => null);
            if (tr?.ok && (tr.hops?.length || tr.unverifiedBranches?.length)) {
              flowTraces.push(tr);
            }
          }
        }
      }
    } catch { /* non-fatal */ }
  }

  // Fallback for mocked tools without project_index
  if (!knownFiles.length && projectModel?.files?.length) {
    knownFiles = [...projectModel.files];
  } else if (!knownFiles.length && projRecord && projects?.sourceDir) {
    try {
      const { getProjectIndex } = await import('../services/project-index.js');
      const idx = await getProjectIndex(projects.sourceDir(projRecord.slug));
      knownFiles = idx.files.map((f) => f.path);
    } catch { /* ignore */ }
  }

  const intelRanked = projectModel ? rankRelevantFiles(projectModel, query, { limit: 24 }).map((r) => r.path) : [];
  const toolRanked = Array.isArray(relevantRes?.files) ? relevantRes.files.map((f) => f.path) : [];
  const rankedList = [...new Set([...toolRanked, ...intelRanked])];
  if (!rankedList.length) {
    rankedList.push(...knownFiles.filter((f) => /\.(js|mjs|ts|py|go|rs|rb|php|html|css|json)$/i.test(f)).slice(0, 12));
  }

  const impact = (projectModel && rankedList.length)
    ? analyzeImpact(projectModel, rankedList.slice(0, 8))
    : null;
  const relevantMemory = (memory && typeof memory.selectRelevantMemory === 'function')
    ? memory.selectRelevantMemory(projectKey, { query, targetFiles: rankedList.slice(0, 16) })
    : null;

  // Also include served assets linked from entry HTML / CSS and ecosystem manifests
  const servedAssets = Array.isArray(statsRes?.served?.servedAssets) ? statsRes.served.servedAssets : [];
  const manifests = Array.isArray(projectModel?.ecosystem?.manifests) ? projectModel.ecosystem.manifests : ['package.json'];
  const candidateFiles = [];
  for (const rel of [...rankedList.slice(0, 12), ...servedAssets.slice(0, 8), ...manifests.slice(0, 4)]) {
    if (rel && !candidateFiles.includes(rel) && (!knownFiles.length || knownFiles.includes(rel))) {
      candidateFiles.push(rel);
    }
  }
  const isComplexRecon = query.length > 100 || /(?:upgrade|refactor|architecture|security|database|backend|frontend|nâng cấp|toàn bộ|hệ thống|kiến trúc|bảo mật|cơ sở dữ liệu|sửa lỗi|fix|improve)/iu.test(query);
  const filesToRead = candidateFiles.slice(0, isComplexRecon ? 16 : 12);

  // Read windowed contents + outlines in parallel
  const [readRes, outlineRes] = await Promise.all([
    filesToRead.length
      ? tools.run('read_file', { projectId: projectKey, paths: filesToRead, windowed: true, query }, opts).catch(() => null)
      : Promise.resolve(null),
    filesToRead.length
      ? tools.run('outline', { projectId: projectKey, paths: filesToRead.slice(0, 12) }, opts).catch(() => null)
      : Promise.resolve(null),
  ]);

  const sections = [];
  const realTotalFiles = statsRes?.fileCount ?? treeRes?.total ?? knownFiles.length;
  const sourceHash = statsRes?.sourceHash || treeRes?.sourceHash || null;

  if (proj?.name) {
    sections.push(`PROJECT: ${proj.name} (${proj.status || 'UNKNOWN'}) | totalFiles: ${realTotalFiles} | totalLines: ${statsRes?.totalLines || 0} | sourceHash: ${sourceHash || '—'}`);
  } else {
    sections.push(`PROJECT STATS: totalFiles=${realTotalFiles} totalLines=${statsRes?.totalLines || 0} sourceHash=${sourceHash || '—'}`);
  }

  if (statsRes?.stack || statsRes?.served || statsRes?.theme) {
    sections.push([
      statsRes.stack?.languages?.length ? `Stack languages: ${statsRes.stack.languages.join(', ')}` : '',
      statsRes.stack?.frameworks?.length ? `Frameworks: ${statsRes.stack.frameworks.join(', ')}` : '',
      statsRes.served?.entryPoint ? `Server entry: ${statsRes.served.entryPoint} (start: ${statsRes.served.startCommand || 'default'})` : '',
      statsRes.served?.staticDirs?.length ? `Static dirs: ${statsRes.served.staticDirs.join(', ')}` : '',
      statsRes.served?.htmlChains?.length ? `Served HTML chains: ${JSON.stringify(statsRes.served.htmlChains)}` : '',
      statsRes.theme?.strategy ? `Theme/CSS strategy: ${statsRes.theme.strategy} (darkSelector=${statsRes.theme.hasDarkSelector}, cssVars=${statsRes.theme.hasCssVars})` : '',
      Array.isArray(statsRes.topDirectories) ? `Top directories: ${statsRes.topDirectories.slice(0, 10).map((d) => `${d.dir}(${d.files}f/${d.lines}L)`).join(', ')}` : '',
      Array.isArray(statsRes.largestFiles) ? `Largest files: ${statsRes.largestFiles.slice(0, 8).map((f) => `${f.path}(${f.lineCount}L)`).join(', ')}` : '',
    ].filter(Boolean).join('\n'));
  }

  if (knownFiles.length) {
    const shown = knownFiles.slice(0, 160);
    const invTrunc = realTotalFiles > shown.length ? ` (showing ${shown.length} of ${realTotalFiles}; truncated: true)` : '';
    sections.push(`FILE INVENTORY (${realTotalFiles} total files)${invTrunc}:\n${shown.join(', ')}`);
  }

  if (relevantRes?.files?.length) {
    sections.push(`TOP RANKED RELEVANT FILES FOR REQUEST:\n${relevantRes.files.slice(0, 12).map((f) => `- ${f.path} (${f.lineCount || '?'} lines, served=${Boolean(f.isServed)})`).join('\n')}`);
  }

  if (outlineRes?.outlines?.length) {
    const outLines = outlineRes.outlines
      .filter((o) => Array.isArray(o.symbols) && o.symbols.length)
      .map((o) => `OUTLINE ${o.path} (${o.totalLines}L):\n${o.symbols.slice(0, 20).join('\n')}`);
    if (outLines.length) sections.push(outLines.join('\n\n'));
  }

  if (Array.isArray(evidenceLedger) && evidenceLedger.length) {
    sections.push(`PANEL EVIDENCE LEDGER (verified prior observations):\n${evidenceLedger.slice(-10).map((e) => `- ${e.path || e.tool}${e.lines ? `:${e.lines}` : ''} — ${e.conclusion || e.query || 'inspected'}`).join('\n')}`);
  }

  // Latest jobs / tests / diagnosis / advisor
  const opsLines = [];
  const recentJobs = (jobsRes?.jobs || []).slice(0, 5).map((j) => `${j.type}:${j.status}${j.error ? `(${String(j.error).slice(0, 100)})` : ''}`);
  if (recentJobs.length) opsLines.push(`Recent jobs: ${recentJobs.join('; ')}`);
  if (testRes?.results?.length) {
    const latest = testRes.results[0];
    opsLines.push(`Latest test result: status=${latest.status} (${latest.created_at || ''})`);
  }
  if (testRes?.lastTest?.status) opsLines.push(`Last verify: ${JSON.stringify(testRes.lastTest).slice(0, 500)}`);
  if (diagRes?.diagnosis) opsLines.push(`Diagnosis: ${JSON.stringify(diagRes.diagnosis).slice(0, 700)}`);
  if (advRes?.advisor) opsLines.push(`Advisor: ${JSON.stringify(advRes.advisor).slice(0, 500)}`);
  if (previewLogsRes?.topErrors?.length) {
    opsLines.push(`Preview Top Errors: ${JSON.stringify(previewLogsRes.topErrors.slice(0, 3)).slice(0, 600)}`);
  }
  if (browserChecksRes?.latest) {
    const bc = browserChecksRes.latest;
    const bcCompact = {
      verdict: bc.verdict,
      reason: bc.reason,
      consoleErrors: (bc.consoleErrors || []).slice(0, 3),
      pageErrors: (bc.pageErrors || []).slice(0, 3),
      failedRequests: (bc.failedRequests || []).slice(0, 4),
      domDiagnostics: bc.domDiagnostics || null,
    };
    opsLines.push(`Browser Check (latest): ${JSON.stringify(bcCompact).slice(0, 900)}`);
  }
  if (backendContractRes && (backendContractRes.ok === false || (Array.isArray(backendContractRes.codeSafetyIssues) && backendContractRes.codeSafetyIssues.length))) {
    const issuePayload = Array.isArray(backendContractRes.issues) && backendContractRes.issues.length
      ? backendContractRes.issues
      : (backendContractRes.codeSafetyIssues || backendContractRes);
    opsLines.push(`Backend Contract / Upload Safety Issues: ${JSON.stringify(issuePayload).slice(0, 950)}`);
  }
  if (Array.isArray(chatHistRes?.messages) && chatHistRes.messages.length) {
    const userMsgs = chatHistRes.messages
      .filter((m) => m?.role === 'user' && m?.text)
      .slice(-3)
      .map((m) => String(m.text).replace(/\s+/g, ' ').slice(0, 180));
    if (userMsgs.length) opsLines.push(`Recent User Messages: ${userMsgs.join(' || ')}`);
  }
  if (opsLines.length) sections.push(opsLines.join('\n'));

  // File content excerpts filling remaining budget up to targetCharBudget (default 16K, max 18K)
  const fileBodies = Array.isArray(readRes?.files) ? readRes.files : (readRes?.content ? [readRes] : []);
  const headerSoFar = sections.join('\n\n').length;
  const bodyBudget = Math.max(2500, Math.min(18000, targetCharBudget) - Math.min(headerSoFar, 4500));
  let usedBody = 0;
  const snippets = [];
  const omittedBodies = [];
  for (const f of fileBodies) {
    if (!f || f.error || !f.content) continue;
    const room = bodyBudget - usedBody;
    if (room < 350) {
      omittedBodies.push(f.path);
      continue;
    }
    const capped = capText(f.content, Math.min(3600, room - 80));
    const truncNote = (f.truncated || capped.truncated) ? ` [truncated/windowed, totalLines=${f.totalLines || '?'}]` : '';
    const block = `--- ${f.path}${truncNote} ---\n${capped.text}`;
    snippets.push(block);
    usedBody += block.length + 2;
  }
  if (snippets.length) {
    sections.push(`RELEVANT FILE CONTENTS:\n${snippets.join('\n\n')}${omittedBodies.length ? `\n(Omitted file bodies due to char budget: ${omittedBodies.join(', ')})` : ''}`);
  }

  let intelligenceMap = null;
  if (projectModel) {
    const prevMap = (projRecord && typeof projects?.readMetadata === 'function')
      ? await Promise.resolve(projects.readMetadata(projRecord, INTELLIGENCE_MAP_FILE, null)).catch(() => null)
      : null;
    intelligenceMap = (prevMap && Array.isArray(modelDelta) && modelDelta.length)
      ? updateProjectIntelligenceMapIncremental(prevMap, projectModel, {
          changedFiles: modelDelta,
          runtimeSignals,
          evidenceLedger,
          impact,
          flowTraces: flowTraces.length ? flowTraces : null,
        })
      : buildProjectIntelligenceMap(projectModel, {
          runtimeSignals,
          evidenceLedger,
          impact,
          flowTraces,
        });
  }
  if (intelligenceMap && projRecord && typeof projects?.saveMetadata === 'function') {
    await Promise.resolve(projects.saveMetadata(projRecord, INTELLIGENCE_MAP_FILE, intelligenceMap)).catch(() => {});
  }

  if (projectModel) {
    const intelBrief = buildProjectIntelligenceBrief(projectModel, {
      query,
      impact,
      relevantMemory,
      maxChars: 2200,
    });
    if (intelBrief) sections.push(intelBrief);
  }
  if (intelligenceMap) {
    const mapSummary = formatIntelligenceMapSummary(intelligenceMap, { maxChars: 1600 });
    if (mapSummary) sections.push(mapSummary);
  }
  if (flowTraces.length) {
    const tr = flowTraces[0];
    const hopLine = (tr.hops || []).slice(0, 10).map((h) => `${h.stage}:${h.file}${h.line ? `:${h.line}` : ''}`).join(' -> ');
    const unvLine = (tr.unverifiedBranches || []).length ? ` | unverified: ${tr.unverifiedBranches.slice(0, 3).join('; ')}` : '';
    if (hopLine || unvLine) {
      sections.push(`EXECUTION FLOW TRACE (${tr.targetRoute || tr.query || 'entry'}):\n${hopLine}${unvLine}`.slice(0, 900));
    }
  }

  const projectBrief = redactText(capText(sections.join('\n\n'), Math.max(6000, Math.min(18000, targetCharBudget + 1500))).text);

  const classifiedRefs = filesToRead.map((p) => ({ path: p, verificationStatus: 'verified_source' }));
  const runtimeRefs = [];
  if (previewLogsRes?.lines?.length || previewLogsRes?.topErrors?.length) runtimeRefs.push({ tool: 'get_preview_logs', verificationStatus: classifyEvidenceItem({ tool: 'get_preview_logs', ok: true }) });
  if (browserChecksRes?.latest) runtimeRefs.push({ tool: 'get_browser_checks', verificationStatus: classifyEvidenceItem({ tool: 'get_browser_checks', ok: true }) });
  if (testRes?.results?.length || testRes?.lastTest?.status) runtimeRefs.push({ tool: 'get_test_results', verificationStatus: classifyEvidenceItem({ tool: 'get_test_results', ok: true }) });
  const allLedgerEntries = [...classifiedRefs, ...runtimeRefs, ...(Array.isArray(evidenceLedger) ? evidenceLedger : [])];
  const evidenceSummary = summarizeEvidenceConfidence(allLedgerEntries);

  const result = {
    projectBrief,
    knownFiles,
    stats: statsRes,
    relevantFiles: rankedList.slice(0, 16),
    servedAssets,
    projectModel,
    intelligenceMap,
    runtimeSignals,
    impact,
    relevantMemory,
    evidenceRefs: classifiedRefs,
    evidenceSummary,
    sourceHash,
    cacheHit: false,
    facts: {
      project: proj,
      fileCount: realTotalFiles,
      recentJobs,
      hasDiagnosis: Boolean(diagRes?.diagnosis),
      sourceHash,
    },
  };
  if (cacheKey) {
    if (reconCache.size >= MAX_RECON_CACHE) {
      const oldest = reconCache.keys().next().value;
      if (oldest) reconCache.delete(oldest);
    }
    reconCache.set(cacheKey, result);
  }
  return result;
}

export default { runPrePlanRecon, clearReconCache };
