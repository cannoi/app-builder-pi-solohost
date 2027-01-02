import fs from 'node:fs/promises';
import path from 'node:path';
import { evaluateProductDepth } from '../jobs/product-checklist.js';
import { buildCustomizePrompt } from './first-run-quality.js';

const MAX_ROUNDS = 4;
const PROGRESS_SAFETY_MAX_ROUNDS = 6;

/**
 * Simple, deterministic 4-signal Progress Rule.
 * Returns progressed=true when any concrete product metric moved forward:
 *   1) substantive app files written/changed
 *   2) product checklist score increased
 *   3) product checklist defect count decreased
 *   4) static syntax or DOM mismatch error count decreased (when provided)
 */
export function evaluateRoundProgress(prev = {}, curr = {}) {
  const prevScore = Number(prev.score ?? 0) || 0;
  const currScore = Number(curr.score ?? 0) || 0;
  const prevIssues = Array.isArray(prev.issues) ? prev.issues.length : (Number(prev.issueCount ?? 0) || 0);
  const currIssues = Array.isArray(curr.issues) ? curr.issues.length : (Number(curr.issueCount ?? 0) || 0);
  const filesDelta = Math.max(0, Number(curr.filesChanged ?? 0) || 0);
  const scoreDelta = currScore - prevScore;
  const issueDelta = prevIssues - currIssues; // positive = fewer defects
  const prevSyntax = Number.isFinite(Number(prev.syntaxErrors)) ? Number(prev.syntaxErrors) : null;
  const currSyntax = Number.isFinite(Number(curr.syntaxErrors)) ? Number(curr.syntaxErrors) : null;
  const syntaxDelta = (prevSyntax !== null && currSyntax !== null) ? (prevSyntax - currSyntax) : 0;
  const prevDom = Number.isFinite(Number(prev.domMismatchCount)) ? Number(prev.domMismatchCount) : null;
  const currDom = Number.isFinite(Number(curr.domMismatchCount)) ? Number(curr.domMismatchCount) : null;
  const domDelta = (prevDom !== null && currDom !== null) ? (prevDom - currDom) : 0;

  const reasons = [];
  if (filesDelta > 0) reasons.push(`files:+${filesDelta}`);
  if (scoreDelta > 0) reasons.push(`score:+${scoreDelta}`);
  if (issueDelta > 0) reasons.push(`issues:-${issueDelta}`);
  if (syntaxDelta > 0) reasons.push(`syntax:-${syntaxDelta}`);
  if (domDelta > 0) reasons.push(`dom:-${domDelta}`);

  return {
    progressed: reasons.length > 0,
    reasons,
    filesDelta,
    scoreDelta,
    issueDelta,
    syntaxDelta,
    domDelta,
  };
}

function buildProgressContextBlock({ bestCheckpoint, keptFiles, remainingIssues, round }) {
  if (round <= 1) return '';
  const lines = [
    '\n[SAVED PROGRESS CONTEXT — KEEP COMPLETED WORK, DO NOT ROLL BACK OR REWRITE UNCHANGED FILES]',
    `- Best checkpoint so far: round ${bestCheckpoint.round}, score ${bestCheckpoint.score}/100, ${bestCheckpoint.issues.length} issue(s).`,
  ];
  if (keptFiles.length) lines.push(`- Substantive files already updated (preserve them): ${keptFiles.slice(-10).join(', ')}.`);
  if (remainingIssues.length) lines.push(`- Focus ONLY on fixing these remaining issues: ${remainingIssues.slice(0, 6).join(', ')}.`);
  return lines.join('\n');
}

async function saveInitLoopContext(projects, project, payload) {
  try {
    if (projects && typeof projects.saveMetadata === 'function') {
      await projects.saveMetadata(project, 'init-loop-context.json', payload);
    }
  } catch { /* non-fatal */ }
}

async function fileExists(p) {
  try { await fs.access(p); return true; } catch { return false; }
}

export async function assessProjectCompleteness(sourceDir) {
  const checks = {
    hasPackageJson: await fileExists(path.join(sourceDir, 'package.json')),
    hasDockerfile: await fileExists(path.join(sourceDir, 'Dockerfile')),
    hasCompose: await fileExists(path.join(sourceDir, 'docker-compose.yml')),
    hasConfigOptions: await fileExists(path.join(sourceDir, 'config_options.yml')),
    hasServer: await fileExists(path.join(sourceDir, 'src', 'server.js'))
      || await fileExists(path.join(sourceDir, 'server.js')),
    hasPublic: await fileExists(path.join(sourceDir, 'public', 'index.html'))
      || await fileExists(path.join(sourceDir, 'index.html')),
  };
  let healthOk = false;
  for (const rel of ['src/server.js', 'server.js']) {
    const p = path.join(sourceDir, rel);
    if (!(await fileExists(p))) continue;
    try {
      const txt = await fs.readFile(p, 'utf8');
      if (/\/health/.test(txt)) healthOk = true;
    } catch { /* ignore */ }
  }
  checks.hasHealth = healthOk;
  const depth = await evaluateProductDepth(sourceDir, {});
  const missing = ['hasDockerfile', 'hasCompose', 'hasConfigOptions'].filter((k) => !checks[k]);
  return {
    checks,
    missing,
    fileCount: depth.metrics?.files ?? 0,
    score: depth.score,
    depth,
    usable: missing.length === 0 && depth.ok,
  };
}

import { createHash } from 'node:crypto';

const customizationCache = new Map();

async function quickSourceHash(sourceDir) {
  const h = createHash('sha256');
  for (const rel of ['package.json', 'src/server.js', 'server.js', 'public/index.html', 'public/app.js']) {
    const txt = await fs.readFile(path.join(sourceDir, rel), 'utf8').catch(() => '');
    if (txt) h.update(`${rel}:${txt.length}:${txt.slice(0, 512)}|`);
  }
  return h.digest('hex').slice(0, 16);
}

export async function runInitQualityLoop({
  project, projects, idea, templateId, emit, improveProject, testAndMaybeFix, hasAi = false, maxRounds = MAX_ROUNDS, progressSafetyMaxRounds = PROGRESS_SAFETY_MAX_ROUNDS, blueprintHash = null, language = '', deferFinalVerify = false,
} = {}) {
  const sourceDir = projects.sourceDir(project.slug);
  const baseRoundsCap = Math.max(1, Math.min(MAX_ROUNDS, Number(maxRounds) || MAX_ROUNDS));
  const safetyRoundsCap = Math.max(baseRoundsCap, Math.min(PROGRESS_SAFETY_MAX_ROUNDS, Number(progressSafetyMaxRounds) || PROGRESS_SAFETY_MAX_ROUNDS));
  let dynamicRoundsCap = baseRoundsCap;
  const rounds = [];
  let assessment = await assessProjectCompleteness(sourceDir);
  rounds.push({ round: 0, phase: 'baseline', score: assessment.score, usable: assessment.usable, issues: assessment.depth?.issues });

  const sHash = await quickSourceHash(sourceDir);
  const cacheKey = blueprintHash ? `${blueprintHash}:${sHash}` : null;
  if (cacheKey && assessment.usable && customizationCache.has(cacheKey)) {
    return {
      ok: true,
      customized: true,
      cached: true,
      assessment,
      rounds,
      roundsRun: 0,
      blockedReason: null,
      mode: 'blueprint-source-cache',
    };
  }

  if (!hasAi) {
    if (!deferFinalVerify) {
      try { await testAndMaybeFix?.(projects.get(project.id), emit); } catch { /* optional */ }
    }
    assessment = await assessProjectCompleteness(sourceDir);
    rounds.push({ round: 0, phase: 'no-ai-test', score: assessment.score, usable: assessment.usable });
    return {
      ok: assessment.usable,
      assessment,
      rounds,
      roundsRun: 0,
      mode: 'template-baseline-only',
      blockedReason: assessment.usable ? null : 'AI is not configured and the template did not meet the product quality gate.',
    };
  }

  let stalledCount = 0;
  let lastProgressSnapshot = { score: assessment.score, issues: [...(assessment.depth?.issues || [])] };
  let bestCheckpoint = {
    round: 0,
    score: assessment.score,
    issues: [...(assessment.depth?.issues || [])],
    customized: false,
    filesChanged: 0,
  };
  const keptFiles = [];
  const progressLog = [];
  let stalledReason = null;
  let customized = false;
  let totalAppFilesChanged = 0;
  let extensionsUsed = 0;
  const fatalAiErrRe = /No verified AI model is available|Connect a provider or refresh its models|No active AI key|API key is not configured|AI authentication failed|rate[- ]?limit|quota|remaining quota|all configured ai providers|AI_RATE_LIMIT|AI_QUOTA|AI_WEAK_MODEL_BLOCKED|AI_TOOL_CALLING_UNAVAILABLE|AI_LOCKED_MODEL_EXHAUSTED|AI_LOCKED_MODEL_FAILED|No fallback model was used|temporarily unavailable/i;

  for (let i = 1; i <= dynamicRoundsCap; i += 1) {
    if (assessment.usable && customized && i > 1) break;
    const progressCtxBlock = buildProgressContextBlock({
      bestCheckpoint,
      keptFiles,
      remainingIssues: assessment.depth?.issues || [],
      round: i,
    });
    const prompt = `${buildCustomizePrompt({ idea, templateId, phase: Math.min(i, baseRoundsCap), assessment, language })}${progressCtxBlock}`;
    emit?.('init_loop', 'running', `Quality phase ${i}/${dynamicRoundsCap} (professional UI + domain features)…`);
    let testErr = '';
    let improveFailed = false;
    let stopForFatalAi = false;
    let improveTested = null;
    let roundSubstantiveFilesChanged = 0;
    try {
      const improveRes = await improveProject(projects.get(project.id), prompt, emit, {
        initQualityLoop: true,
        deferFinalVerify: true,
        skipIndependentQa: true,
      });
      improveTested = improveRes?.tested || null;
      const touched = (Array.isArray(improveRes?.files) && improveRes.files.length)
        ? improveRes.files
        : (Array.isArray(improveRes?.changedFiles) ? improveRes.changedFiles : []);
      const appFiles = touched.filter((f) => {
        const p = String(typeof f === 'string' ? f : f?.path || '').trim();
        return p && !/^solohost\//i.test(p) && !/^(?:docker-compose\.ya?ml|config_options\.ya?ml)$/i.test(p);
      });
      const isDeterministicRecipe = Boolean(
        improveRes && (
          improveRes.provider === 'deterministic-recipe'
          || String(improveRes.model || '').startsWith('recipe:')
        ),
      );
      const NON_SUBSTANTIVE_CUSTOMIZE_RE = /(?:^|\/)(?:blueprint\.json|metadata\/.*|\.builder-template\.json|README\.md|CHANGELOG\.md)$|\.css$/i;
      const substantiveAppFiles = appFiles.filter((f) => {
        const p = String(typeof f === 'string' ? f : f?.path || '').trim();
        return p && !NON_SUBSTANTIVE_CUSTOMIZE_RE.test(p);
      });
      roundSubstantiveFilesChanged = isDeterministicRecipe ? 0 : substantiveAppFiles.length;
      for (const f of substantiveAppFiles) {
        const p = String(typeof f === 'string' ? f : f?.path || '').trim();
        if (p && !keptFiles.includes(p)) keptFiles.push(p);
      }
      const outcome = String(improveRes?.outcome || '').toUpperCase();
      const errDetail = String(improveRes?.brief || improveRes?.explanation || improveRes?.message || '');
      const appliedOutcomes = new Set(['APPLIED', 'DONE', 'PARTIAL', 'SUCCESS']);
      const candidateApplied = Boolean(
        !isDeterministicRecipe && (
          improveRes === undefined
          || (substantiveAppFiles.length > 0 && (
            appliedOutcomes.has(outcome)
            || (!outcome && improveRes?.ok !== false && !improveRes?.rolledBack && !improveRes?.failed)
          ))
        ),
      );
      let stillHasRawTemplateLeftovers = false;
      if (candidateApplied && improveRes !== undefined) {
        const postCheck = await assessProjectCompleteness(sourceDir).catch(() => null);
        stillHasRawTemplateLeftovers = Boolean(postCheck?.depth?.issues?.includes('ui_raw_template_leftovers'));
      }
      const looksApplied = candidateApplied && !stillHasRawTemplateLeftovers;
      if (looksApplied) {
        customized = true;
        totalAppFilesChanged += substantiveAppFiles.length || appFiles.length;
        try {
          const metaPath = path.join(sourceDir, '.builder-template.json');
          const raw = await fs.readFile(metaPath, 'utf8');
          const meta = JSON.parse(raw);
          meta.originalTemplateUntouched = false;
          meta.appCustomized = true;
          meta.customizedAt = new Date().toISOString();
          meta.customizedRound = i;
          await fs.writeFile(metaPath, JSON.stringify(meta, null, 2));
        } catch { /* optional stamp */ }
      } else if (outcome === 'NEEDS_ACTION' && fatalAiErrRe.test(errDetail)) {
        improveFailed = true;
        stopForFatalAi = true;
        stalledReason = errDetail.slice(0, 300);
      } else if (isDeterministicRecipe || stillHasRawTemplateLeftovers || outcome === 'FAILED' || outcome === 'ROLLED_BACK' || outcome === 'NEEDS_ACTION' || (!appliedOutcomes.has(outcome) && improveRes?.ok === false)) {
        improveFailed = true;
      }
      rounds.push({
        round: i,
        phase: stopForFatalAi ? 'improve_fatal' : 'improve',
        outcome: outcome || (improveRes?.ok === false ? 'failed' : 'done'),
        filesChanged: roundSubstantiveFilesChanged,
        customized,
        ...(isDeterministicRecipe ? { skippedRecipe: improveRes?.model || 'deterministic-recipe' } : {}),
        ...(stillHasRawTemplateLeftovers ? { residualLeftovers: true } : {}),
        ...(stopForFatalAi ? { error: stalledReason } : {}),
      });
    } catch (err) {
      improveFailed = true;
      const errMsg = String(err.message || err).slice(0, 300);
      if (['AI_NO_KEY', 'AI_AUTH', 'AI_QUOTA', 'AI_MODEL_UNAVAILABLE', 'AI_RATE_LIMIT', 'AI_WEAK_MODEL_BLOCKED', 'AI_TOOL_CALLING_UNAVAILABLE', 'AI_LOCKED_MODEL_EXHAUSTED', 'AI_LOCKED_MODEL_FAILED'].includes(err?.code) || fatalAiErrRe.test(errMsg)) {
        stopForFatalAi = true;
        stalledReason = errMsg;
      }
      rounds.push({ round: i, phase: stopForFatalAi ? 'improve_fatal' : 'improve_error', error: errMsg });
    }
    if (stopForFatalAi) {
      emit?.('init_loop', 'done', stalledReason || 'Stopped early due to AI provider/model configuration error.');
      break;
    }
    const alreadyVerifiedInImprove = Boolean(
      deferFinalVerify
      || (
        !improveFailed
        && improveTested
        && !improveTested.skipped
        && (improveTested.staticResult || improveTested.runtimeResult || improveTested.preview)
      ),
    );
    if (alreadyVerifiedInImprove) {
      rounds.push({ round: i, phase: 'test', tested: deferFinalVerify ? 'deferred-to-final-verify' : 'reused-from-improve' });
    } else {
      try {
        const tested = await testAndMaybeFix?.(projects.get(project.id), emit);
        rounds.push({ round: i, phase: 'test', tested: tested?.status || 'done' });
      } catch (err) {
        testErr = String(err.message || err).slice(0, 200);
        rounds.push({ round: i, phase: 'test_error', error: testErr });
      }
    }
    assessment = await assessProjectCompleteness(sourceDir);
    const currIssues = [...(assessment.depth?.issues || [])];
    const progress = evaluateRoundProgress(lastProgressSnapshot, {
      score: assessment.score,
      issues: currIssues,
      filesChanged: roundSubstantiveFilesChanged,
    });
    lastProgressSnapshot = { score: assessment.score, issues: currIssues };
    progressLog.push({
      round: i,
      score: assessment.score,
      issues: currIssues,
      filesChanged: roundSubstantiveFilesChanged,
      progressed: progress.progressed,
      reasons: progress.reasons,
      at: new Date().toISOString(),
    });
    if (
      assessment.score > bestCheckpoint.score
      || (assessment.score === bestCheckpoint.score && currIssues.length < bestCheckpoint.issues.length)
      || (customized && !bestCheckpoint.customized)
    ) {
      bestCheckpoint = {
        round: i,
        score: assessment.score,
        issues: currIssues,
        customized,
        filesChanged: totalAppFilesChanged,
      };
    }
    await saveInitLoopContext(projects, project, {
      updatedAt: new Date().toISOString(),
      bestCheckpoint,
      keptFiles: [...keptFiles],
      remainingIssues: currIssues,
      progressLog: progressLog.slice(-10),
      extensionsUsed,
      dynamicRoundsCap,
      safetyRoundsCap,
    });

    rounds.push({
      round: i,
      phase: 'assess',
      score: assessment.score,
      usable: assessment.usable,
      issues: currIssues,
      progressed: progress.progressed,
      progressReasons: progress.reasons,
    });
    if (assessment.usable && customized) break;

    if (progress.progressed) {
      stalledCount = 0;
      // Progress-earned extension: if we reached the soft cap while making concrete measurable progress,
      // grant +1 extension round (never past safetyRoundsCap) instead of cutting off working momentum.
      if (i >= dynamicRoundsCap && dynamicRoundsCap < safetyRoundsCap) {
        dynamicRoundsCap += 1;
        extensionsUsed += 1;
        emit?.('init_loop', 'running', `Measured progress (${progress.reasons.join(', ')}) — extending from saved checkpoint (${i + 1}/${dynamicRoundsCap})…`);
      }
    } else {
      stalledCount += 1;
    }

    if (stalledCount >= 2) {
      stalledReason = !customized
        ? `Stopped early after round ${i} (template was not customized with domain features across consecutive attempts).`
        : `Stopped early after round ${i} (no measurable progress across 2 consecutive rounds; best checkpoint score ${bestCheckpoint.score}/100 preserved).`;
      emit?.('init_loop', 'done', stalledReason);
      break;
    }
  }
  const requiresCustomization = Boolean(hasAi && templateId);
  const customizationGateOk = !requiresCustomization || customized;
  const finalOk = Boolean(assessment.usable && customizationGateOk);
  if (cacheKey && finalOk && customized) {
    customizationCache.set(cacheKey, true);
  }
  return {
    ok: finalOk,
    customized,
    appFilesChanged: totalAppFilesChanged,
    keptFiles,
    bestCheckpoint,
    progressLog,
    extensionsUsed,
    assessment,
    rounds,
    roundsRun: rounds.filter((r) => r.phase === 'assess').length,
    maxRounds: dynamicRoundsCap,
    safetyMaxRounds: safetyRoundsCap,
    blockedReason: finalOk
      ? null
      : (!customizationGateOk
        ? (stalledReason || 'Template was not customized with domain-specific UI, data, and security logic yet.')
        : (stalledReason || 'quality requirements remain unmet')),
    mode: 'ai-quality-loop',
  };
}

export default { assessProjectCompleteness, runInitQualityLoop, evaluateRoundProgress };

