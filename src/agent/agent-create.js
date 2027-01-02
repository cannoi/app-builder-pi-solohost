/**
 * Agent-driven Create / Build / Repair (v1.41).
 *
 * runAgentCreate  — replaces the 3-phase JSON codegen with a native tool-calling session that writes files with
 *                   write_file, verifies with node.check / npm.test and fixes with search_replace.
 * runAgentRepair  — replaces the single-shot JSON patch in the repair loop (run inside the repair controller's
 *                   checkpoint/rollback; extra guard here: bounded number of changed files).
 * runAgentReview  — parallel read-only reviewer subagents (backend / frontend / SoloHost package) + one fix pass.
 *
 * All three THROW (or return applied:false) instead of half-succeeding or falling back to a legacy pipeline.
 * Code writing strictly requires tool-calling models.
 */
import fs from 'node:fs/promises';
import { SYSTEM_BUILD, SYSTEM_LITE, codePrompt } from '../ai/prompts.js';
import { languageInstruction } from '../ai/language.js';
import { listFiles } from '../utils/fsx.js';
import { runNativeAgentSession } from './execute-bridge.js';
import { runParallelExplorers } from './subagents.js';
import { buildProjectContextSnapshot, formatContextHintsBlock } from './project-context.js';
import { generateDesignDirection } from '../design/design-direction.js';
import { FILE_BLOCK_INSTRUCTIONS, parseFileBlocks, writeFileBlocksToSandbox } from './file-block-fallback.js';
import { normalizeSelectedElement, formatSelectedElementBlock } from '../shared/selected-element.js';

const NODE_RUNTIME_MAJOR = Number.parseInt(String(process.versions?.node || '0').split('.')[0], 10) || 0;
const NODE_SQLITE_HINT = NODE_RUNTIME_MAJOR >= 22
  ? `RUNTIME: Node ${process.version} — built-in node:sqlite (DatabaseSync) IS available (NO better-sqlite3 / native C++ addons needed, do NOT probe process.version).`
  : `RUNTIME: Node ${process.version} — node:sqlite is unavailable; use atomic JSON storage under data/*.json (no native C++ addons).`;

const CREATE_PREAMBLE = `TOOL MODE (overrides the output format of the specification below).
Do NOT return JSON and do NOT return a "files" array. Create the application by calling write_file or small batch_write_files (1-2 files max per call to avoid output timeouts). Write complete, working files (no placeholders, no "...").
${NODE_SQLITE_HINT}
Call get_workspace_status only if you genuinely need an inventory (do NOT re-read files you just wrote in the same session).
If you need a reusable inspection/codegen/verification helper script, create it with create_sandbox_tool and run it with run_sandbox_tool (runs inside the project sandbox).
CRITICAL DEPENDENCY & EXPRESS RULE: Always pin exact/caret versions in package.json (NEVER use "*" or "latest"). If using Express, pin "express": "^4.21.2" (or if using Express 5, NEVER write app.get('*', ...) — use app.get('/{*splat}', ...)).
Order: package.json + src/server.js → data/API layer → frontend (public/index.html + public/app.js, then public/styles.css).
Then verify LIVE before calling finish: run_command node.check on server/entry files, call start_preview, then exercise the live server with preview_request (GET /health, core API read/write/upload routes) and inspect preview_logs if any request fails or hangs. Fix every failure with search_replace. Finally call finish with a short plain-language summary written in the user's language.
Everything in the SPECIFICATION about product depth, design direction, security and language still applies.`;

const CONTINUE_PREAMBLE = `TOOL MODE — CONTINUE / COMPLETE EXISTING PROJECT (not a blank create).
The project directory ALREADY contains source files. Your job is to finish missing pieces, fix gaps, or refresh content — not to pretend this is empty.
- Call get_workspace_status (or list_files) first if you need an inventory.
- Prefer search_replace for targeted edits on existing files (especially src/server.js, public/app.js, public/index.html, public/styles.css, package.json). Do NOT rewrite whole critical files for small changes.
- Use write_file for brand-new files or small files only. Weak/small models are guarded from wholesale overwrites of critical existing files and must use search_replace.
- If a custom helper script would speed up checking/transforming files, create it with create_sandbox_tool and run it with run_sandbox_tool.
- Do NOT stop only because a file already exists.
- After changes, run_command node.check on edited JS entry files, then start_preview (with restart=true after server edits) + preview_request to verify live endpoints before calling finish; inspect preview_logs on any error and fix with search_replace.
- Call finish with a short plain-language summary in the user's language when the required files are present, verified, and coherent.
Required baseline: package.json + at least one runnable entry (e.g. src/server.js or equivalent) + supporting app files.`;

export async function detectHasWebUi(sourceDir) {
  if (!sourceDir) return false;
  const files = (await listFiles(sourceDir).catch(() => []))
    .map((f) => String(f || '').replace(/\\/g, '/'))
    .filter((f) => f && !/(^|\/)(node_modules|\.git|\.builder-sandboxes)(\/|$)/i.test(f));
  return files.some((f) => /(?:^|\/)(?:public|client|dist|web|src)?\/?index\.html?$/i.test(f) || /\.html?$/i.test(f));
}


function listMissingRequiredFiles(files = []) {
  const names = new Set(files.map((f) => f.replace(/\\/g, '/')));
  const missing = [];
  const hasPkg = names.has('package.json') || [...names].some((n) => n.endsWith('/package.json') && n.split('/').length === 2);
  if (!hasPkg) missing.push('package.json');
  const hasEntry = [...names].some((n) => /(?:^|\/)(?:src\/)?(?:server|index|app|main)\.(?:m?js|cjs|ts|py)$/i.test(n) || /\.(m?js|cjs|ts|py)$/.test(n));
  if (!hasEntry) missing.push('src/server.js');
  const hasHtml = [...names].some((n) => /(?:^|\/)index\.html$/i.test(n));
  if (!hasHtml) missing.push('public/index.html');
  return missing;
}

function mustWrite(files) {
  const names = new Set(files.map((f) => f.replace(/\\/g, '/')));
  const hasPkg = names.has('package.json') || [...names].some((n) => n.endsWith('/package.json') && n.split('/').length === 2);
  const hasEntry = [...names].some((n) => /\.(m?js|cjs|ts|py|html)$/.test(n));
  return files.length >= 4 && hasPkg && hasEntry;
}

const PINNED_DEP_DEFAULTS = Object.freeze({
  express: '^4.21.2',
  cors: '^2.8.5',
  dotenv: '^16.4.7',
  helmet: '^8.0.0',
  morgan: '^1.10.0',
  zod: '^3.24.2',
  bcryptjs: '^2.4.3',
  uuid: '^11.0.5',
  compression: '^1.7.5',
});

export async function normalizeGeneratedPackageJson(dest) {
  const pkgPath = `${dest.replace(/\/+$/, '')}/package.json`;
  let raw = '';
  try { raw = await fs.readFile(pkgPath, 'utf8'); } catch { return { changed: false, updates: [] }; }
  let pkg;
  try { pkg = JSON.parse(raw); } catch { return { changed: false, updates: [] }; }
  if (!pkg || typeof pkg !== 'object') return { changed: false, updates: [] };
  const updates = [];
  for (const field of ['dependencies', 'devDependencies']) {
    const deps = pkg[field];
    if (!deps || typeof deps !== 'object') continue;
    for (const [name, version] of Object.entries(deps)) {
      const v = String(version || '').trim();
      if (v === '*' || v === 'latest' || v === 'x' || v === 'next' || !v) {
        const pinned = PINNED_DEP_DEFAULTS[name.toLowerCase()] || '^1.0.0';
        deps[name] = pinned;
        updates.push(`${field}.${name}: "${v}" -> "${pinned}"`);
      } else if (name.toLowerCase() === 'express' && /^(?:\^|~|>=)?\s*5\./.test(v)) {
        // Check if any JS file uses Express 4 wildcard app.get('*', ...)
        deps[name] = '^4.21.2';
        updates.push(`${field}.express: "${v}" -> "^4.21.2"`);
      }
    }
  }
  if (updates.length) {
    await fs.writeFile(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');
  }
  return { changed: updates.length > 0, updates };
}

export async function runAgentCreate({ ai, project, projects = null, snapshots = null, plan, dest, emit = () => {}, langOpts = {}, jobId = null, signal = null, log = null, allowBrowser = false, enableFileBlockFallback = false, extraRulesBlock = '', selectedSkills = null, toolSelection = null } = {}) {
  await fs.mkdir(dest, { recursive: true });
  // A2: detect existing project so Continue/Retry does not use blank-create prompt
  const priorFiles = (await listFiles(dest).catch(() => [])).filter((f) => !/(^|\/)(node_modules|\.git)\//.test(f));
  const isContinue = priorFiles.length > 0;
  const existingInventoryBlock = isContinue
    ? `\n\nEXISTING FILES (${priorFiles.length}):\n- ${priorFiles.slice(0, 40).join('\n- ')}${priorFiles.length > 40 ? '\n- …' : ''}\nComplete missing required pieces; overwrite or search_replace as needed.`
    : '';
  const designDirection = generateDesignDirection(project?.idea || '', project?.slug || project?.name || '');
  const spec = codePrompt(project, plan, '', langOpts, { toolMode: true, simpleApp: true, designDirection });
  const ctxSnap = await buildProjectContextSnapshot(dest, { prompt: `${project?.idea || ''} ${spec.slice(0, 600)}`, selectedSkills }).catch(() => null);
  const hintsBlock = ctxSnap ? formatContextHintsBlock(ctxSnap) : '';
  const hubState = typeof ai?.hub?.state === 'function'
    ? ai.hub.state()
    : (typeof ai?.status === 'function' ? ai.status()?.hub : null);
  const isModelLocked = Boolean(
    hubState?.lockPreferredModel
    && (hubState?.preferredModel || (Array.isArray(hubState?.preferredModels) && hubState.preferredModels.length > 0)),
  );
  const lockedRef = String(hubState?.preferredModel || hubState?.preferredModels?.[0] || '').trim();
  const isToolUnsupportedLock = (eOrS) => {
    const code = String(eOrS?.code || eOrS?.errorCode || '').toUpperCase();
    const reason = String(eOrS?.reasonCode || '').toUpperCase();
    const stop = String(eOrS?.stopReason || '').toLowerCase();
    return reason === 'MODEL_TOOL_CALLING_UNSUPPORTED'
      || code === 'MODEL_TOOL_CALLING_UNSUPPORTED'
      || stop === 'no_tool_call'
      || stop === 'repeated_tool_batch'
      || (stop === 'max_iterations' && Number(eOrS?.writes || 0) === 0);
  };
  const isLockedFatal = (eOrS) => {
    if (!eOrS) return false;
    const lockedFlag = Boolean(
      isModelLocked
      || eOrS?.noFallback
      || eOrS?.code === 'AI_LOCKED_MODEL_EXHAUSTED'
      || eOrS?.code === 'AI_LOCKED_MODEL_FAILED'
      || eOrS?.errorCode === 'AI_LOCKED_MODEL_EXHAUSTED'
      || eOrS?.errorCode === 'AI_LOCKED_MODEL_FAILED',
    );
    return lockedFlag && !isToolUnsupportedLock(eOrS);
  };

  const createStartedAt = Date.now();
  let writes = 0;
  let totalAiCalls = 0;
  let totalToolCalls = 0;
  let totalTokensUsed = 0;
  let totalReadCacheHits = 0;
  let totalReadCacheSavedBytes = 0;
  const allStrategyPivots = [];
  let lastSession = null;
  let session = null;
  let toolFailures = 0;
  let lastError = null;
  const avoidModels = new Set();
  const rememberAvoid = (prov, mod) => {
    if (isModelLocked) return;
    if (mod) {
      avoidModels.add(String(mod));
      if (prov) avoidModels.add(`${prov}:${mod}`);
    }
  };
  const maxAttempts = isModelLocked ? 1 : 2;

  // Attempt native tool calling (locked: 1 strict attempt; unlocked: up to 2 attempts rotating away from broken models).
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    let attemptWrites = 0;
    try {
      session = await runNativeAgentSession({
        ai,
        sourceDir: dest,
        system: SYSTEM_BUILD,
        task: 'AGENT_CREATE',
        projectId: project.id,
        project,
        projects,
        snapshots,
        jobId,
        allowWrite: true,
        allowExec: toolSelection?.allowExec !== undefined ? Boolean(toolSelection.allowExec) : true,
        includeIntel: isContinue,
        allowWeb: false,
        allowDbProbe: false,
        allowBrowser: toolSelection?.allowBrowser === true ? true : Boolean(allowBrowser),
        profile: 'create',
        strictTools: true,
        allowNonNativeFallback: false,
        requireCompletion: true,
        avoidModels: isModelLocked ? [] : [...avoidModels],
        completionCheck: async () => {
          const curFiles = (await listFiles(dest)).filter((f) => !/(^|\/)(node_modules|\.git)\//.test(f));
          return mustWrite(curFiles);
        },
        prompt: `${isContinue ? CONTINUE_PREAMBLE : CREATE_PREAMBLE}${extraRulesBlock ? `\n\n${String(extraRulesBlock).slice(0, 2600)}` : ''}${hintsBlock ? `\n\n${hintsBlock}` : ''}${existingInventoryBlock}\n\nSPECIFICATION:\n${spec}`,
        limits: { maxIterations: isContinue ? 12 : 10, maxToolCalls: 60, maxWrites: 45, maxCallsPerTurn: 8, maxReadOnlyConsecutive: 2, maxNoWriteIterations: isContinue ? 5 : 4 },
        signal,
        onProgress: (e) => {
          if (e.type === 'agent_thinking') {
            emit('thinking', 'running', JSON.stringify({
              iteration: e.iteration || 1,
              provider: e.provider || '',
              model: e.model || '',
              native: Boolean(e.native),
              reasoning: String(e.reasoning || '').slice(0, 900),
              tools: Array.isArray(e.tools) ? e.tools.slice(0, 8) : [],
            }));
          } else if (e.type === 'agent_tools_completed') {
            attemptWrites = Number(e.writes ?? attemptWrites) || 0;
            const cumulative = writes + attemptWrites;
            emit('code', 'running', `Agent building your app… ${cumulative} files written, step ${e.iteration}`);
          } else if (e.type === 'agent_guard' && e.reason === 'forced_write_gate') {
            emit('code', 'running', 'Finished inspecting project — requesting AI to write source files now…');
          } else if (e.type === 'agent_guard' && e.reason === 'no_progress') {
            emit('code', 'running', 'Stopping early — AI has not written any app files yet.');
          }
        },
      });
      totalAiCalls += Number(session?.aiCalls || 0);
      totalToolCalls += Number(session?.toolCalls || 0);
      totalTokensUsed += Number(session?.tokensUsed || 0);
      totalReadCacheHits += Number(session?.readCacheHits || 0);
      totalReadCacheSavedBytes += Number(session?.readCacheSavedBytes || 0);
      if (Array.isArray(session?.strategyPivots)) allStrategyPivots.push(...session.strategyPivots);
      writes += Number(session?.writes || 0);
      lastSession = session;
      if (session?.stopReason === 'model_error' && !lastError) {
        lastError = Object.assign(new Error(session.error || session.errorCode || 'AI model failed'), {
          code: session.errorCode || 'MODEL_UNAVAILABLE',
          reasonCode: session.reasonCode,
          lockedModel: session.lockedModel || (isModelLocked ? lockedRef : undefined),
          lockedModelName: session.lockedModelName,
          providerName: session.providerName,
          noFallback: Boolean(session.noFallback || isModelLocked),
          retryAfterMs: session.retryAfterMs,
          providerFailures: session.providerFailures,
        });
      }
    } catch (err) {
      lastError = err;
      if (signal?.aborted || err?.code === 'AI_CANCELLED') throw err;
      totalAiCalls += 1;
      writes += attemptWrites;
      const failProv = err?.provider || err?.providerFailures?.[0]?.provider || lastSession?.provider || '';
      const failMod = err?.model || err?.lockedModelName || err?.providerFailures?.[0]?.model || lastSession?.model || '';
      if (!isLockedFatal(err)) rememberAvoid(failProv, failMod);
      session = {
        ...(lastSession || {}),
        ok: false,
        protocol: lastSession?.protocol || 'none',
        provider: failProv || null,
        model: failMod || null,
        stopReason: 'model_error',
        errorCode: err?.code || 'MODEL_UNAVAILABLE',
        reasonCode: err?.reasonCode,
        lockedModel: err?.lockedModel,
        lockedModelName: err?.lockedModelName,
        providerName: err?.providerName,
        noFallback: Boolean(err?.noFallback),
        aiCalls: totalAiCalls,
        toolCalls: totalToolCalls,
        writes,
        summary: lastSession?.summary || '',
      };
      toolFailures += 1;
      if (isLockedFatal(err)) {
        break;
      }
      if (attempt < maxAttempts) {
        emit('code', 'running', 'Retrying with another AI model…');
        continue;
      }
      break;
    }
    const diskNow = (await listFiles(dest)).filter((f) => !/(^|\/)(node_modules|\.git)\//.test(f));
    if (mustWrite(diskNow) && (writes >= 3 || isContinue)) break;
    const isToolLoopStop = session.stopReason === 'repeated_tool_batch' || (session.stopReason === 'max_iterations' && writes === 0);
    if (session.stopReason !== 'no_tool_call' && session.stopReason !== 'model_error' && session.stopReason !== 'model_error_after_progress' && session.stopReason !== 'no_progress' && !isToolLoopStop) break;
    if (isLockedFatal(session)) {
      toolFailures += 1;
      break;
    }
    if (isModelLocked && isToolLoopStop) {
      toolFailures += 1;
      break;
    }
    rememberAvoid(session.provider, session.model);
    toolFailures += 1;
    if (attempt < maxAttempts) {
      emit('code', 'running', 'Retrying with another tool-calling model…');
    }
  }

  await normalizeGeneratedPackageJson(dest).catch(() => {});
  let files = (await listFiles(dest)).filter((f) => !/(^|\/)(node_modules|\.git)\//.test(f));
  const effectiveWrites = Math.max(writes, Number(session?.writes || 0));

  // Hard-capped 1-shot file-block fallback after tool-calling failure:
  // - If model is locked on a non-tool-capable model (no_tool_call / MODEL_TOOL_CALLING_UNSUPPORTED), run 1-shot on that SAME locked model.
  // - If model is locked and failed with quota/rate/auth/timeout/unavailable, NEVER run fallback.
  const canTryFileBlock = enableFileBlockFallback
    && toolFailures >= 1
    && (!lastError || !isLockedFatal(lastError))
    && (!session || !isLockedFatal(session))
    && (isContinue ? !mustWrite(files) : (effectiveWrites < 3 || !mustWrite(files)));
  if (canTryFileBlock) {
    try {
      emit('code', 'running', isModelLocked
        ? 'Writing files using the selected model (file-block mode)…'
        : 'Switching to file-block fallback format…');
      const fbRes = await ai.complete({
        task: 'AGENT_CREATE',
        system: SYSTEM_BUILD,
        prompt: `${FILE_BLOCK_INSTRUCTIONS}${extraRulesBlock ? `\n\n${String(extraRulesBlock).slice(0, 2600)}` : ''}\n\nSPECIFICATION:\n${spec}`,
        json: false,
        requireTools: false,
        avoidModels: isModelLocked ? [] : [...avoidModels],
        projectId: project.id,
        signal,
      });
      const blocks = parseFileBlocks(fbRes?.text || '');
      if (blocks.length >= 2) {
        const fbWritten = await writeFileBlocksToSandbox(dest, blocks);
        await normalizeGeneratedPackageJson(dest).catch(() => {});
        files = (await listFiles(dest)).filter((f) => !/(^|\/)(node_modules|\.git)\//.test(f));
        if (mustWrite(files) || blocks.length >= 3) {
          return {
            files,
            phases: [{ name: 'file-block-fallback', ok: true, stopReason: 'file_block', protocol: 'file-block', provider: fbRes?.provider || null, model: fbRes?.model || null, aiCalls: totalAiCalls + 1, toolCalls: totalToolCalls, tokensUsed: totalTokensUsed + Number(fbRes?.usage?.total_tokens ?? fbRes?.tokens ?? 0), writes: fbWritten.length }],
            fallback: true,
            agent: true,
            protocol: 'file-block',
            provider: fbRes?.provider || null,
            model: fbRes?.model || null,
            designDirection,
            aiCalls: totalAiCalls + 1,
            toolCalls: totalToolCalls,
            tokensUsed: totalTokensUsed + Number(fbRes?.usage?.total_tokens ?? fbRes?.tokens ?? 0),
            writes: fbWritten.length,
            summary: `Created ${fbWritten.length} files via file-block fallback.`,
          };
        }
      }
    } catch (fbErr) {
      if (isModelLocked) lastError = fbErr;
      /* fall through to honest incomplete/locked error */
    }
  }

  const collectCompatibleSuggestions = () => {
    try {
      const pub = typeof ai?.hub?.publicState === 'function' ? ai.hub.publicState() : null;
      const connected = Array.isArray(pub?.availableModels) ? pub.availableModels : [];
      const fromConnected = connected
        .filter((m) => m && m.supportsTools !== false && m.available !== false && m.ref)
        .map((m) => m.ref);
      const unique = [...new Set(fromConnected)].slice(0, 6);
      if (unique.length) return unique;
    } catch { /* ignore */ }
    return ['gemini', 'openai', 'anthropic', 'deepseek', 'openrouter', 'groq', 'mistral'];
  };

  const partialReady = (mustWrite(files) || (effectiveWrites >= 3 && files.length > 0)) && (isContinue || effectiveWrites >= 3);
  if (!enableFileBlockFallback && !partialReady && effectiveWrites === 0 && isToolUnsupportedLock(lastError || session)) {
    const prov = lastError?.provider || session?.provider || null;
    const mod = lastError?.model || session?.model || null;
    const suggestions = collectCompatibleSuggestions().filter((s) => !(prov && mod && s === `${prov}:${mod}`));
    const detailRef = prov && mod ? `${prov}:${mod}` : (mod || prov || 'selected model');
    const sugLabel = suggestions.length ? ` Compatible options: ${suggestions.slice(0, 5).join(', ')}.` : '';
    throw Object.assign(
      new Error(`Model/provider "${detailRef}" does not support native tool-calling required for CREATE.${sugLabel} No silent JSON/file-block fallback or cross-provider switch was performed.`),
      {
        code: 'MODEL_TOOL_CALLING_UNSUPPORTED',
        reasonCode: 'MODEL_TOOL_CALLING_UNSUPPORTED',
        provider: prov,
        model: mod,
        noFallback: true,
        compatibleSuggestions: suggestions,
        ...(files.length > 0 ? { preservedFiles: files.slice(0, 40) } : {}),
      },
    );
  }

  if (lastError && !partialReady && (!session || session.stopReason === 'model_error' || isLockedFatal(lastError))) {
    if (files.length > 0 && typeof lastError === 'object' && lastError) {
      lastError.preservedFiles = files.slice(0, 40);
    }
    throw lastError;
  }

  log?.info?.('Agent create finished', { stopReason: session.stopReason, protocol: session.protocol, provider: session.provider, model: session.model, toolCalls: totalToolCalls || session.toolCalls, aiCalls: totalAiCalls || session.aiCalls, files: files.length, effectiveWrites });
  // A3: result-based done gate (retains valid written files even if final iteration hit step/model limit).
  const complete = mustWrite(files);
  const enoughWrites = isContinue ? (effectiveWrites >= 1 || complete) : (effectiveWrites >= 3);
  const missingRequiredFiles = listMissingRequiredFiles(files);
  if (!complete || !enoughWrites) {
    const isNoTool = session.stopReason === 'no_tool_call' || session.reasonCode === 'MODEL_TOOL_CALLING_UNSUPPORTED';
    const code = isNoTool && !enableFileBlockFallback && effectiveWrites === 0
      ? 'MODEL_TOOL_CALLING_UNSUPPORTED'
      : (session.errorCode || (effectiveWrites >= 1 ? 'INCOMPLETE_BUILD' : (session.stopReason === 'no_tool_call' ? 'NO_TOOL_CALL' : (session.stopReason === 'iteration_limit' || session.stopReason === 'tool_budget' ? 'STEP_LIMIT' : ((session.stopReason === 'model_error' || session.stopReason === 'model_error_after_progress') ? 'MODEL_ERROR_AFTER_PROGRESS' : 'INCOMPLETE_BUILD')))));
    // Progress-preserving path: model_error / incomplete after real disk writes must NOT wipe sandbox work.
    // Return a structured failed/incomplete result so task-sandbox can partial-promote syntax-valid diffs.
    if (files.length > 0 && effectiveWrites >= 1) {
      return {
        files,
        writtenFiles: files.slice(0, 40),
        missingRequiredFiles,
        phases: [{ name: 'agent-native', ok: false, stopReason: session?.stopReason || 'model_error', protocol: session?.protocol, provider: session?.provider, model: session?.model, aiCalls: totalAiCalls || session?.aiCalls, toolCalls: totalToolCalls || session?.toolCalls, writes: effectiveWrites }],
        fallback: false,
        agent: true,
        ok: false,
        status: 'failed',
        incomplete: true,
        partialCheckpoint: true,
        code,
        stopReason: session?.stopReason || 'model_error',
        writes: effectiveWrites,
        effectiveWrites,
        fileCount: files.length,
        error: session?.error || lastError || `Incomplete after ${effectiveWrites} writes (stop: ${session?.stopReason})`,
        protocol: session?.protocol,
        provider: session?.provider || null,
        model: session?.model || null,
        designDirection,
        aiCalls: totalAiCalls || session?.aiCalls,
        toolCalls: totalToolCalls || session?.toolCalls,
        tokensUsed: totalTokensUsed || Number(session?.tokensUsed || 0),
      };
    }
    const suggestions = isNoTool ? collectCompatibleSuggestions() : undefined;
    throw Object.assign(
      new Error(isNoTool && !enableFileBlockFallback
        ? `Model/provider "${session.provider ? `${session.provider}:` : ''}${session.model || 'selected model'}" did not invoke native tools required for CREATE.${suggestions?.length ? ` Compatible options: ${suggestions.slice(0, 5).join(', ')}.` : ''} No silent JSON/file-block fallback or cross-provider switch was performed.`
        : `Agent create produced an incomplete project (${effectiveWrites} agent writes, ${files.length} files, stop: ${session.stopReason})`),
      {
        code,
        stopReason: session.stopReason,
        writes: effectiveWrites,
        fileCount: files.length,
        isContinue,
        missingRequiredFiles,
        ...(suggestions?.length ? { compatibleSuggestions: suggestions } : {}),
        ...(files.length > 0 ? { preservedFiles: files.slice(0, 40) } : {}),
        ...(session?.lockedModel ? { lockedModel: session.lockedModel } : {}),
        ...(session?.lockedModelName ? { lockedModelName: session.lockedModelName } : {}),
        ...(session?.providerName ? { providerName: session.providerName } : {}),
        ...(session?.reasonCode ? { reasonCode: session.reasonCode } : (isNoTool ? { reasonCode: 'MODEL_TOOL_CALLING_UNSUPPORTED' } : {})),
        ...(session?.noFallback || (!enableFileBlockFallback && isNoTool) ? { noFallback: true } : {}),
      },
    );
  }
  return {
    files,
    phases: [{ name: 'agent-native', ok: true, stopReason: session.stopReason, protocol: session.protocol, provider: session.provider, model: session.model, aiCalls: totalAiCalls || session.aiCalls, toolCalls: totalToolCalls || session.toolCalls, writes: effectiveWrites }],
    fallback: false,
    agent: true,
    protocol: session.protocol,
    provider: session.provider || null,
    model: session.model || null,
    designDirection,
    aiCalls: totalAiCalls || session.aiCalls,
    toolCalls: totalToolCalls || session.toolCalls,
    tokensUsed: totalTokensUsed || Number(session?.tokensUsed || 0),
    readCacheHits: totalReadCacheHits,
    readCacheSavedBytes: totalReadCacheSavedBytes,
    strategyPivots: allStrategyPivots,
    durationMs: Date.now() - createStartedAt,
    writes: effectiveWrites,
    summary: session.summary,
  };
}

export async function runAgentEdit({
  ai,
  project,
  projects = null,
  snapshots = null,
  selectedElement = null,
  sourceDir,
  feedback,
  contextText = '',
  langOpts = {},
  jobId = null,
  signal = null,
  emit = () => {},
  allowBrowser = true,
  allowedPaths = [],
  limits = {},
  compactWriteFirst = false,
  avoidModels = [],
  preferredTier = 'auto',
  preferStrongModel = false,
  allowModelEscalation = true,
  lockModel = null,
  expandWorkspace = false,
  allowTemplateRedesign = false,
  selectedSkills = null,
  hasWebUi = null,
  toolSelection = null,
} = {}) {
  const changed = new Map();
  const ctxSnap = compactWriteFirst
    ? null
    : await buildProjectContextSnapshot(sourceDir, { prompt: String(feedback || '').slice(0, 600), selectedSkills }).catch(() => null);
  const hintsBlock = ctxSnap ? formatContextHintsBlock(ctxSnap) : '';
  const hasFullWorkspaceExpand = Boolean(expandWorkspace) || (Array.isArray(allowedPaths) && (allowedPaths.includes('**/*') || allowedPaths.includes('*')));
  const scopeNote = hasFullWorkspaceExpand
    ? '\nWORKSPACE PERMISSION: Full workspace edit access enabled (frontend, backend, API routes, DB/schema, package.json, tests, config inside project root; .env secrets, .git/, .ssh/, node_modules/, credentials remain blocked).'
    : (Array.isArray(allowedPaths) && allowedPaths.length
      ? `\nFOCUS PATHS (edit only what is needed for the root cause): ${allowedPaths.slice(0, 12).join(', ')}`
      : '');
  const normalizedSel = normalizeSelectedElement(selectedElement);
  const selectedBlock = normalizedSel
    ? `\n${formatSelectedElementBlock(normalizedSel, { header: 'SELECTED UI ELEMENT FROM PREVIEW (LOCKED TARGET)' })}`
    : '';
  const rawContext = String(contextText || '');
  const signalText = `${String(feedback || '')}\n${rawContext.slice(0, 4000)}`;
  const isDbSignal = /\b(?:sqlite|sql|database|db_file|dbpath|pragma|schema|table|column|migration|seed|node:sqlite|better-sqlite3|postgres|mysql|mongodb|redis)\b/i.test(signalText);
  const isWebSignal = /\b(?:npm\s+registry|package\s+version|documentation|mdn|github\s+repo|web_search|search_package|official\s+docs)\b/i.test(signalText);
  const detectedWebUi = hasWebUi === null
    ? await detectHasWebUi(sourceDir).catch(() => false)
    : Boolean(hasWebUi);
  // Deterministic browser enablement from project UI presence or selected preview element (locale-independent).
  const isBrowserSignal = Boolean(allowBrowser) && !compactWriteFirst && Boolean(detectedWebUi || normalizedSel);
  const priorityMarkerRe = /\n(?=(?:CURRENT FAILURE EVIDENCE|ACCEPTANCE CRITERIA|CHANGE SPEC|PRIOR ATTEMPTS|UI FREEZE ACTIVE|SURGICAL STRATEGY|MODEL ESCALATION CONTEXT)\b)/;
  let contextBlock = '';
  if (rawContext) {
    const cap = allowTemplateRedesign ? 11500 : (compactWriteFirst ? 9000 : 9500);
    if (rawContext.length <= cap) {
      contextBlock = `\n\nWORKSPACE & TASK CONTEXT:\n${rawContext}`;
    } else {
      const m = priorityMarkerRe.exec(rawContext);
      if (m && m.index > 0) {
        const bg = rawContext.slice(0, m.index);
        const priority = rawContext.slice(m.index).slice(0, 4500);
        const bgBudget = Math.max(2000, cap - priority.length);
        contextBlock = `\n\nWORKSPACE & TASK CONTEXT:\n${bg.slice(0, bgBudget)}\n${priority}`;
      } else {
        contextBlock = `\n\nWORKSPACE & TASK CONTEXT:\n${rawContext.slice(0, cap)}`;
      }
    }
  }
  const modeLead = allowTemplateRedesign
    ? 'TEMPLATE REDESIGN WRITE-FIRST MODE. Starter files are preloaded below. DO NOT call search_replace on README.md or package.json first. IMMEDIATELY call batch_write_files (with overwrite: true, 1-2 focused files MAX per call to avoid output token truncation: e.g. public/index.html + public/styles.css first, then public/app.js), and use targeted search_replace on src/server.js (keeping /health and real SQLite/file persistence).'
    : (compactWriteFirst
      ? 'COMPACT WRITE-FIRST MODE (token-saving). Relevant starter files are already preloaded below — DO NOT spend turn 1 reading files that are already shown. Call batch_write_files (1-2 files max per call) / write_file / search_replace IMMEDIATELY on turn 1 to customize the app.'
      : 'EDIT / IMPROVE TASK (NATIVE TOOL-CALLING MODE).\nInspect relevant files with read/search tools BEFORE editing.');
  const rawTier = String(preferredTier || 'auto').trim() || 'auto';
  const effectivePreferredTier = rawTier !== 'auto' ? rawTier : (preferStrongModel ? 'strong' : 'auto');
  const session = await runNativeAgentSession({
    ai,
    sourceDir,
    system: SYSTEM_BUILD,
    task: 'AGENT_EDIT',
    projectId: project.id,
    project,
    projects,
    snapshots,
    selectedElement: normalizedSel,
    jobId,
    allowWrite: true,
    allowExec: toolSelection?.allowExec !== undefined ? Boolean(toolSelection.allowExec) : true,
    includeIntel: !compactWriteFirst,
    allowWeb: !compactWriteFirst,
    allowDbProbe: !compactWriteFirst,
    allowBrowser: toolSelection?.allowBrowser === false ? false : isBrowserSignal,
    profile: 'edit',
    strictTools: true,
    allowNonNativeFallback: true,
    avoidModels: Array.isArray(avoidModels) ? avoidModels : [],
    preferredTier: effectivePreferredTier,
    preferStrongModel: Boolean(preferStrongModel || effectivePreferredTier === 'strong'),
    allowModelEscalation: allowModelEscalation !== false,
    lockModel,
    expandWorkspace: hasFullWorkspaceExpand,
    allowTemplateRedesign: Boolean(allowTemplateRedesign),
    onChange: (c) => { if (!changed.has(c.path)) changed.set(c.path, c); },
    prompt: `${languageInstruction(feedback || project.idea, langOpts)}${hintsBlock ? `\n\n${hintsBlock}` : ''}\n\n${modeLead} ${allowTemplateRedesign ? 'Prefer small batch_write_files (1-2 complete valid files MAX per call, overwrite:true — never 3-4 full files in one call) or write_file one file at a time over fragile search_replace patches on starter HTML/JS.' : 'Make the smallest complete change using search_replace, small batch_write_files (1-2 files per call for large files), or write_file/move_file/delete_file.'} Use get_workspace_status when you need a quick snapshot. Never weaken existing validation, auth, or tests. NEVER use "*" or "latest" versions in package.json; with Express 5 never use app.get('*', ...).\nAfter editing, verify live: run_command node.check on edited JS files, run npm.test if present, call start_preview (with restart=true after server edits) + preview_request to exercise the fixed routes/UI (check preview_logs on failures), fix any error you introduced, then call finish with a short plain-language summary written in the user's language.${scopeNote}${selectedBlock}${contextBlock}\n\nUSER REQUEST:\n${String(feedback || '').slice(0, 6000)}`,
    limits: compactWriteFirst
      ? { maxIterations: 5, maxToolCalls: 14, maxWrites: 10, maxNoWriteIterations: 2, maxReadOnlyConsecutive: rawContext ? 0 : 1, ...limits }
      : { maxIterations: 10, maxToolCalls: 28, maxWrites: 16, maxNoWriteIterations: 4, maxReadOnlyConsecutive: 2, ...limits },
    signal,
    onProgress: (e) => {
      if (e.type === 'agent_thinking') {
        emit('thinking', 'running', JSON.stringify({
          iteration: e.iteration || 1,
          provider: e.provider || '',
          model: e.model || '',
          native: Boolean(e.native),
          reasoning: String(e.reasoning || '').slice(0, 900),
          tools: Array.isArray(e.tools) ? e.tools.slice(0, 8) : [],
        }));
      } else if (e.type === 'agent_tools_completed') {
        emit('repair', 'running', `Agent editing… ${e.writes ?? 0} writes, step ${e.iteration}`);
      }
    },
  });
  const files = [...changed.keys()];
  return {
    ok: session.ok,
    applied: files.length > 0,
    files,
    filesChanged: files,
    summary: session.summary || session.finalText || '',
    rootCause: session.summary ? String(session.summary).slice(0, 260) : '',
    protocol: session.protocol,
    provider: session.provider || null,
    model: session.model || null,
    aiCalls: session.aiCalls,
    toolCalls: session.toolCalls,
    tokensUsed: Number(session.tokensUsed || 0),
    durationMs: Number(session.durationMs || 0),
    strategyPivots: session.strategyPivots || [],
    readCacheHits: Number(session.readCacheHits || 0),
    readCacheSavedBytes: Number(session.readCacheSavedBytes || 0),
    writes: session.writes,
    writesChanged: session.writesChanged ?? 0,
    writesUnchanged: session.writesUnchanged ?? 0,
    writesFailed: session.writesFailed ?? 0,
    stopReason: session.stopReason,
    errorCode: session.errorCode || null,
    error: session.error || '',
    session,
  };
}

const MAX_REPAIR_FILES = 8;

export async function runAgentRepair({
  ai,
  project,
  projects = null,
  snapshots = null,
  sourceDir,
  errorText,
  langOpts = {},
  jobId = null,
  signal = null,
  emit = () => {},
  allowBrowser = true,
  limits = null,
  avoidModels = [],
  preferredTier = 'strong',
  preferStrongModel = true,
  allowModelEscalation = true,
  lockModel = null,
  expandWorkspace = true,
  hasWebUi = null,
  toolSelection = null,
} = {}) {
  const changed = new Map();
  const ctxSnap = await buildProjectContextSnapshot(sourceDir, { prompt: String(errorText || '').slice(0, 600) }).catch(() => null);
  const hintsBlock = ctxSnap ? formatContextHintsBlock(ctxSnap) : '';
  const errTextStr = String(errorText || '');
  const shouldUseBrowser = Boolean(allowBrowser) && (
    hasWebUi === null ? await detectHasWebUi(sourceDir).catch(() => false) : Boolean(hasWebUi)
  );
  const shouldUseDb = /\b(?:sqlite|sql|database|db_file|dbpath|pragma|table|column|node:sqlite|better-sqlite3|postgres|mysql|mongodb|redis)\b/i.test(errTextStr);
  const shouldUseWeb = /\b(?:npm\s+registry|package\s+version|cannot\s+find\s+package|documentation|mdn)\b/i.test(errTextStr);
  const isHybrid = String(process.env.BUILDER_ENGINE || 'hybrid').toLowerCase() === 'hybrid';
  const defaultLimits = isHybrid
    ? { maxIterations: 4, maxToolCalls: 14, maxWrites: 6, maxNoWriteIterations: 4, maxReadOnlyConsecutive: 2 }
    : { maxIterations: 6, maxToolCalls: 20, maxWrites: 8, maxNoWriteIterations: 4, maxReadOnlyConsecutive: 2 };
  const rawRepairTier = String(preferredTier || 'strong').trim() || 'strong';
  const effectiveRepairTier = rawRepairTier !== 'auto' ? rawRepairTier : (preferStrongModel ? 'strong' : 'auto');
  const session = await runNativeAgentSession({
    ai,
    sourceDir,
    system: SYSTEM_BUILD,
    task: 'AGENT_REPAIR',
    projectId: project.id,
    project,
    projects,
    snapshots,
    jobId,
    allowWrite: true,
    allowExec: toolSelection?.allowExec !== undefined ? Boolean(toolSelection.allowExec) : true,
    includeIntel: true,
    allowWeb: shouldUseWeb,
    allowDbProbe: shouldUseDb,
    allowBrowser: toolSelection?.allowBrowser === false ? false : shouldUseBrowser,
    profile: 'edit',
    strictTools: true,
    allowNonNativeFallback: true,
    preferredTier: effectiveRepairTier,
    preferStrongModel: Boolean(preferStrongModel || effectiveRepairTier === 'strong'),
    allowModelEscalation: allowModelEscalation !== false,
    lockModel,
    expandWorkspace: Boolean(expandWorkspace),
    avoidModels: Array.isArray(avoidModels) ? avoidModels : [],
    onChange: (c) => { if (!changed.has(c.path)) changed.set(c.path, c); },
    prompt: `${languageInstruction(project.idea, langOpts)}${hintsBlock ? `\n\n${hintsBlock}` : ''}\n\nREPAIR TASK. The project fails its checks. Find the root cause with the read/intel tools (and start_preview + preview_request / preview_logs / browser tools when diagnosing live runtime or UI failures), make the SMALLEST change that fixes it (search_replace), then restart preview if server code changed and re-run the failing check with run_command / preview_request before calling finish. Do not change unrelated files, do not rewrite working code, do not touch secrets or deployment descriptors unless the evidence points there. NEVER use "*" in package.json; with Express 5 never use app.get('*', ...).\n\nFAILURE EVIDENCE:\n${String(errorText || '').slice(0, 6000)}`,
    limits: { ...defaultLimits, ...(limits && typeof limits === 'object' ? limits : {}) },
    signal,
    onProgress: (e) => {
      if (e.type === 'agent_thinking') {
        emit('thinking', 'running', JSON.stringify({
          iteration: e.iteration || 1,
          provider: e.provider || '',
          model: e.model || '',
          native: Boolean(e.native),
          reasoning: String(e.reasoning || '').slice(0, 900),
          tools: Array.isArray(e.tools) ? e.tools.slice(0, 8) : [],
        }));
      } else if (e.type === 'agent_tools_completed') {
        emit('repair', 'running', `Agent fixing… step ${e.iteration}`);
      }
    },
  });
  const files = [...changed.keys()];
  const meta = {
    protocol: session.protocol,
    provider: session.provider || null,
    model: session.model || null,
    aiCalls: session.aiCalls,
    toolCalls: session.toolCalls,
    tokensUsed: Number(session.tokensUsed || 0),
    durationMs: Number(session.durationMs || 0),
    strategyPivots: session.strategyPivots || [],
    readCacheHits: Number(session.readCacheHits || 0),
    readCacheSavedBytes: Number(session.readCacheSavedBytes || 0),
    writes: session.writes,
    stopReason: session.stopReason,
  };
  if (!files.length) return { applied: false, reason: 'agent made no change', session, ...meta };
  if (files.length > MAX_REPAIR_FILES) return { applied: false, reason: `agent touched ${files.length} files (> ${MAX_REPAIR_FILES}); rejected`, files, session, rollbackNeeded: true, ...meta };
  return { applied: session.ok, files, session, rollbackNeeded: !session.ok, ...meta };
}

const REVIEWERS = [
  { id: 'backend', focus: 'server code, API routes, validation, persistence, error handling, security (injection, secrets, auth), health endpoint' },
  { id: 'frontend', focus: 'UI files: every screen from the plan exists and is wired to the API, empty/loading/error states, accessibility basics, both languages' },
  { id: 'solohost', focus: 'Dockerfile, docker-compose.yml (127.0.0.1 bind, pi.ui.primary label), config_options.yml, .env.example, README/INSTALL accuracy' },
];

export async function runAgentReview({ ai, project, sourceDir, plan = null, langOpts = {}, jobId = null, signal = null, emit = () => {} } = {}) {
  const planText = plan ? JSON.stringify(plan).slice(0, 5000) : '';
  const explore = await runParallelExplorers({
    ai, sourceDir, system: SYSTEM_LITE, projectId: project.id, jobId, signal, concurrency: 3,
    specs: REVIEWERS.map((r) => ({
      id: r.id,
      prompt: `Review this generated app (${project.name}) for: ${r.focus}.\nPLAN: ${planText}\nList only REAL defects you verified by reading the code, one per line, each starting with "ISSUE: <path>: <problem>". If none, reply "NO ISSUES".`,
    })),
    onProgress: (e) => { if (e.type === 'subagent_done') emit('review', 'running', `Reviewer ${e.id} finished`); },
  });
  const issues = explore.results.flatMap((r) => String(r.summary || '').split('\n').filter((l) => /^\s*ISSUE:/i.test(l)));
  if (!issues.length) return { issues: [], fixed: false, explorers: explore.results };
  const fix = await runAgentRepair({ ai, project, sourceDir, langOpts, jobId, signal, emit, errorText: `Reviewer findings (verify each before fixing; ignore any that are not real):\n${issues.slice(0, 20).join('\n')}` });
  return { issues, fixed: Boolean(fix.applied), files: fix.files || [], explorers: explore.results, fix };
}
