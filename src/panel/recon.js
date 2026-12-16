/**
 * Pre-Plan Recon helper (P9):
 * Uses P1+P2 read tools BEFORE planning to gather a 6K–10K character,
 * evidence-grounded Project Brief with real fileCount, entry/served resolution,
 * top-ranked files + windowed snippets, CSS/JS outlines, and latest tests.
 */
import { GENERAL_PROJECT_KEY } from './memory.js';
import { redactText, capText } from './redact.js';

export async function runPrePlanRecon({
  tools = null,
  projects = null,
  projectKey = GENERAL_PROJECT_KEY,
  goal = '',
  evidenceLedger = [],
  targetCharBudget = 8500,
} = {}) {
  if (!tools || !projectKey || projectKey === GENERAL_PROJECT_KEY) {
    return {
      projectBrief: '',
      knownFiles: [],
      stats: null,
      relevantFiles: [],
      servedAssets: [],
      evidenceRefs: Array.isArray(evidenceLedger) ? evidenceLedger : [],
      sourceHash: null,
    };
  }

  const opts = { boundProjectKey: projectKey };
  const query = String(goal || 'application architecture routes UI styles tests').trim();

  const [proj, statsRes, relevantRes, jobsRes, diagRes, advRes, testRes, previewLogsRes, browserChecksRes, backendContractRes, chatHistRes] = await Promise.all([
    tools.run('get_project', { projectId: projectKey }, opts).catch(() => null),
    tools.run('project_stats', { projectId: projectKey }, opts).catch(() => null),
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

  // Always get full path inventory cleanly (up to 400 paths with explicit truncation metadata)
  const treeRes = await tools.run('tree', { projectId: projectKey, limit: 400 }, opts).catch(() => null);
  let knownFiles = Array.isArray(treeRes?.files) ? treeRes.files.filter((f) => !f.endsWith('/')) : [];

  // Fallback for mocked tools without project_index
  if (!knownFiles.length && projects?.get) {
    try {
      const p = projects.get(projectKey);
      if (p) {
        const { getProjectIndex } = await import('../services/project-index.js');
        const idx = await getProjectIndex(projects.sourceDir(p.slug));
        knownFiles = idx.files.map((f) => f.path);
      }
    } catch { /* ignore */ }
  }

  const rankedList = Array.isArray(relevantRes?.files) && relevantRes.files.length
    ? relevantRes.files.map((f) => f.path)
    : knownFiles.filter((f) => /\.(js|mjs|ts|html|css|json)$/i.test(f)).slice(0, 12);

  // Also include served assets linked from entry HTML / CSS if not yet in top ranked list
  const servedAssets = Array.isArray(statsRes?.served?.servedAssets) ? statsRes.served.servedAssets : [];
  const candidateFiles = [];
  for (const rel of [...rankedList.slice(0, 6), ...servedAssets.slice(0, 4), 'package.json']) {
    if (rel && !candidateFiles.includes(rel) && (!knownFiles.length || knownFiles.includes(rel))) {
      candidateFiles.push(rel);
    }
  }
  const filesToRead = candidateFiles.slice(0, 6);

  // Read windowed contents + outlines in parallel
  const [readRes, outlineRes] = await Promise.all([
    filesToRead.length
      ? tools.run('read_file', { projectId: projectKey, paths: filesToRead, windowed: true, query }, opts).catch(() => null)
      : Promise.resolve(null),
    filesToRead.length
      ? tools.run('outline', { projectId: projectKey, paths: filesToRead.slice(0, 4) }, opts).catch(() => null)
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
    const shown = knownFiles.slice(0, 80);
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
  if (backendContractRes && backendContractRes.ok === false) {
    opsLines.push(`Backend Contract Issues: ${JSON.stringify(backendContractRes.issues || backendContractRes).slice(0, 500)}`);
  }
  if (Array.isArray(chatHistRes?.messages) && chatHistRes.messages.length) {
    const userMsgs = chatHistRes.messages
      .filter((m) => m?.role === 'user' && m?.text)
      .slice(-3)
      .map((m) => String(m.text).replace(/\s+/g, ' ').slice(0, 180));
    if (userMsgs.length) opsLines.push(`Recent User Messages: ${userMsgs.join(' || ')}`);
  }
  if (opsLines.length) sections.push(opsLines.join('\n'));

  // File content excerpts filling remaining budget up to targetCharBudget (default 8.5K, max 10K)
  const fileBodies = Array.isArray(readRes?.files) ? readRes.files : (readRes?.content ? [readRes] : []);
  const headerSoFar = sections.join('\n\n').length;
  const bodyBudget = Math.max(2500, Math.min(10000, targetCharBudget) - Math.min(headerSoFar, 4500));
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
    const capped = capText(f.content, Math.min(2600, room - 80));
    const truncNote = (f.truncated || capped.truncated) ? ` [truncated/windowed, totalLines=${f.totalLines || '?'}]` : '';
    const block = `--- ${f.path}${truncNote} ---\n${capped.text}`;
    snippets.push(block);
    usedBody += block.length + 2;
  }
  if (snippets.length) {
    sections.push(`RELEVANT FILE CONTENTS:\n${snippets.join('\n\n')}${omittedBodies.length ? `\n(Omitted file bodies due to char budget: ${omittedBodies.join(', ')})` : ''}`);
  }

  const projectBrief = redactText(capText(sections.join('\n\n'), Math.max(6000, Math.min(10000, targetCharBudget + 1500))).text);

  return {
    projectBrief,
    knownFiles,
    stats: statsRes,
    relevantFiles: rankedList.slice(0, 16),
    servedAssets,
    evidenceRefs: filesToRead.map((p) => ({ path: p })),
    sourceHash,
    facts: {
      project: proj,
      fileCount: realTotalFiles,
      recentJobs,
      hasDiagnosis: Boolean(diagRes?.diagnosis),
      sourceHash,
    },
  };
}

export default { runPrePlanRecon };
