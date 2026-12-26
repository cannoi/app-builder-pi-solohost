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

const CREATE_PREAMBLE = `TOOL MODE (overrides the output format of the specification below).
Do NOT return JSON and do NOT return a "files" array. Create the application by calling batch_write_files (preferred when writing 2-8 files in one call) or write_file (one file per call). Write complete, working files (no placeholders, no "...").
Call get_workspace_status if you need a quick inventory of files, git/package state, and custom tools.
If you need a reusable inspection/codegen/verification helper script, create it with create_sandbox_tool and run it with run_sandbox_tool (runs inside the project sandbox).
CRITICAL DEPENDENCY & EXPRESS RULE: Always pin exact/caret versions in package.json (NEVER use "*" or "latest"). If using Express, pin "express": "^4.21.2" (or if using Express 5, NEVER write app.get('*', ...) — use app.get('/{*splat}', ...)).
Order: package.json + src/server.js → API/data layer → frontend (public/index.html, public/styles.css, public/app.js).
Then verify: run_command node.check on each server/entry file, and npm.test when a test script exists. Fix every failure with search_replace (read the file first). Finally call finish with a short plain-language summary written in the user's language.
Everything in the SPECIFICATION about product depth, design direction, security and language still applies.`;

const CONTINUE_PREAMBLE = `TOOL MODE — CONTINUE / COMPLETE EXISTING PROJECT (not a blank create).
The project directory ALREADY contains source files. Your job is to finish missing pieces, fix gaps, or refresh content — not to pretend this is empty.
- Call get_workspace_status (or list_files) first if you need an inventory.
- Prefer search_replace for targeted edits on existing files (especially src/server.js, public/app.js, public/index.html, public/styles.css, package.json). Do NOT rewrite whole critical files for small changes.
- Use write_file for brand-new files or small files only. Weak/small models are guarded from wholesale overwrites of critical existing files and must use search_replace.
- If a custom helper script would speed up checking/transforming files, create it with create_sandbox_tool and run it with run_sandbox_tool.
- Do NOT stop only because a file already exists.
- After changes, run_command node.check on edited JS entry files; fix failures with search_replace.
- Call finish with a short plain-language summary in the user's language when the required files are present and coherent.
Required baseline: package.json + at least one runnable entry (e.g. src/server.js or equivalent) + supporting app files.`;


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

export async function runAgentCreate({ ai, project, projects = null, snapshots = null, plan, dest, emit = () => {}, langOpts = {}, jobId = null, signal = null, log = null, allowBrowser = false, enableFileBlockFallback = false, extraRulesBlock = '' } = {}) {
  await fs.mkdir(dest, { recursive: true });
  // A2: detect existing project so Continue/Retry does not use blank-create prompt
  const priorFiles = (await listFiles(dest).catch(() => [])).filter((f) => !/(^|\/)(node_modules|\.git)\//.test(f));
  const isContinue = priorFiles.length > 0;
  const existingInventoryBlock = isContinue
    ? `\n\nEXISTING FILES (${priorFiles.length}):\n- ${priorFiles.slice(0, 40).join('\n- ')}${priorFiles.length > 40 ? '\n- …' : ''}\nComplete missing required pieces; overwrite or search_replace as needed.`
    : '';
  const designDirection = generateDesignDirection(project?.idea || '', project?.slug || project?.name || '');
  const spec = codePrompt(project, plan, '', langOpts, { toolMode: true, simpleApp: true, designDirection });
  const ctxSnap = await buildProjectContextSnapshot(dest, { prompt: `${project?.idea || ''} ${spec.slice(0, 600)}` }).catch(() => null);
  const hintsBlock = ctxSnap ? formatContextHintsBlock(ctxSnap) : '';
  const hubState = typeof ai?.hub?.state === 'function' ? ai.hub.state() : null;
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
      || stop === 'no_tool_call';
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

  let writes = 0;
  let totalAiCalls = 0;
  let totalToolCalls = 0;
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
        allowExec: true,
        includeIntel: false,
        allowWeb: false,
        allowDbProbe: false,
        allowBrowser: false,
        profile: 'create',
        strictTools: true,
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
          if (e.type === 'agent_tools_completed') {
            attemptWrites = Number(e.writes ?? attemptWrites) || 0;
            const cumulative = writes + attemptWrites;
            emit('code', 'running', `Agent building your app… ${cumulative} files written, step ${e.iteration}`);
          } else if (e.type === 'agent_guard' && e.reason === 'forced_write_gate') {
            emit('code', 'running', 'Đã hoàn tất đọc dự án — đang yêu cầu AI ghi mã nguồn ngay…');
          } else if (e.type === 'agent_guard' && e.reason === 'no_progress') {
            emit('code', 'running', 'Stopping early — AI has not written any app files yet.');
          }
        },
      });
      totalAiCalls += Number(session?.aiCalls || 0);
      totalToolCalls += Number(session?.toolCalls || 0);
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
    if (session.stopReason !== 'no_tool_call' && session.stopReason !== 'model_error' && session.stopReason !== 'no_progress') break;
    if (isLockedFatal(session)) {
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
            phases: [{ name: 'file-block-fallback', ok: true, stopReason: 'file_block', protocol: 'file-block', provider: fbRes?.provider || null, model: fbRes?.model || null, aiCalls: totalAiCalls + 1, toolCalls: totalToolCalls, writes: fbWritten.length }],
            fallback: true,
            agent: true,
            protocol: 'file-block',
            provider: fbRes?.provider || null,
            model: fbRes?.model || null,
            designDirection,
            aiCalls: totalAiCalls + 1,
            toolCalls: totalToolCalls,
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

  const partialReady = mustWrite(files) && (isContinue || effectiveWrites >= 3);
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
  if (!complete || !enoughWrites) {
    const code = session.errorCode || (session.stopReason === 'no_tool_call' ? 'NO_TOOL_CALL' : (session.stopReason === 'iteration_limit' || session.stopReason === 'tool_budget' ? 'STEP_LIMIT' : 'INCOMPLETE_BUILD'));
    throw Object.assign(
      new Error(`Agent create produced an incomplete project (${effectiveWrites} agent writes, ${files.length} files, stop: ${session.stopReason})`),
      {
        code,
        stopReason: session.stopReason,
        writes: effectiveWrites,
        fileCount: files.length,
        isContinue,
        ...(files.length > 0 ? { preservedFiles: files.slice(0, 40) } : {}),
        ...(session?.lockedModel ? { lockedModel: session.lockedModel } : {}),
        ...(session?.lockedModelName ? { lockedModelName: session.lockedModelName } : {}),
        ...(session?.providerName ? { providerName: session.providerName } : {}),
        ...(session?.reasonCode ? { reasonCode: session.reasonCode } : {}),
        ...(session?.noFallback ? { noFallback: true } : {}),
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
} = {}) {
  const changed = new Map();
  const ctxSnap = compactWriteFirst
    ? null
    : await buildProjectContextSnapshot(sourceDir, { prompt: String(feedback || '').slice(0, 600) }).catch(() => null);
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
  const contextBlock = contextText ? `\n\nWORKSPACE & TASK CONTEXT:\n${String(contextText).slice(0, compactWriteFirst ? 10500 : 10000)}` : '';
  const modeLead = compactWriteFirst
    ? 'COMPACT WRITE-FIRST MODE (token-saving). Relevant starter files are already preloaded below — DO NOT spend turn 1 reading files that are already shown. Call write_file / search_replace IMMEDIATELY on turn 1 to customize the app.'
    : 'EDIT / IMPROVE TASK (NATIVE TOOL-CALLING MODE).\nInspect relevant files with read/search tools BEFORE editing.';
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
    allowExec: true,
    includeIntel: !compactWriteFirst,
    allowWeb: !compactWriteFirst,
    allowDbProbe: !compactWriteFirst,
    allowBrowser: compactWriteFirst ? false : Boolean(allowBrowser),
    strictTools: true,
    avoidModels: Array.isArray(avoidModels) ? avoidModels : [],
    preferredTier: effectivePreferredTier,
    preferStrongModel: Boolean(preferStrongModel || effectivePreferredTier === 'strong'),
    allowModelEscalation: allowModelEscalation !== false,
    lockModel,
    expandWorkspace: hasFullWorkspaceExpand,
    allowTemplateRedesign: Boolean(allowTemplateRedesign),
    onChange: (c) => { if (!changed.has(c.path)) changed.set(c.path, c); },
    prompt: `${languageInstruction(feedback || project.idea, langOpts)}${hintsBlock ? `\n\n${hintsBlock}` : ''}\n\n${modeLead} Make the smallest complete change using search_replace, batch_write_files (preferred for 2-8 files in one call), or write_file/move_file/delete_file. Use get_workspace_status when you need a quick snapshot, and create_sandbox_tool/run_sandbox_tool if a reusable sandbox helper script helps. Never weaken existing validation, auth, or tests. NEVER use "*" or "latest" versions in package.json; with Express 5 never use app.get('*', ...).\nAfter editing, run_command node.check on edited JS files and npm.test if present, fix any error you introduced, then call finish with a short plain-language summary written in the user's language.${scopeNote}${selectedBlock}${contextBlock}\n\nUSER REQUEST:\n${String(feedback || '').slice(0, 6000)}`,
    limits: compactWriteFirst
      ? { maxIterations: 5, maxToolCalls: 14, maxWrites: 10, maxNoWriteIterations: 2, ...limits }
      : { maxIterations: 8, maxToolCalls: 28, maxWrites: 14, maxNoWriteIterations: 4, maxReadOnlyConsecutive: 2, ...limits },
    signal,
    onProgress: (e) => {
      if (e.type === 'agent_tools_completed') {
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
} = {}) {
  const changed = new Map();
  const ctxSnap = await buildProjectContextSnapshot(sourceDir, { prompt: String(errorText || '').slice(0, 600) }).catch(() => null);
  const hintsBlock = ctxSnap ? formatContextHintsBlock(ctxSnap) : '';
  const shouldUseBrowser = Boolean(allowBrowser) || /console error|page error|uncaught|browser|dom|ui|button|modal|click|404|failed request/i.test(String(errorText || ''));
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
    allowExec: true,
    includeIntel: true,
    allowWeb: true,
    allowDbProbe: true,
    allowBrowser: shouldUseBrowser,
    strictTools: true,
    preferredTier: effectiveRepairTier,
    preferStrongModel: Boolean(preferStrongModel || effectiveRepairTier === 'strong'),
    allowModelEscalation: allowModelEscalation !== false,
    lockModel,
    expandWorkspace: Boolean(expandWorkspace),
    avoidModels: Array.isArray(avoidModels) ? avoidModels : [],
    onChange: (c) => { if (!changed.has(c.path)) changed.set(c.path, c); },
    prompt: `${languageInstruction(project.idea, langOpts)}${hintsBlock ? `\n\n${hintsBlock}` : ''}\n\nREPAIR TASK. The project fails its checks. Find the root cause with the read/intel tools (and preview_logs/browser tools when diagnosing live UI failures), make the SMALLEST change that fixes it (search_replace), then re-run the failing check with run_command and call finish. Do not change unrelated files, do not rewrite working code, do not touch secrets or deployment descriptors unless the evidence points there. NEVER use "*" in package.json; with Express 5 never use app.get('*', ...).\n\nFAILURE EVIDENCE:\n${String(errorText || '').slice(0, 6000)}`,
    limits: { ...defaultLimits, ...(limits && typeof limits === 'object' ? limits : {}) },
    signal,
    onProgress: (e) => { if (e.type === 'agent_tools_completed') emit('repair', 'running', `Agent fixing… step ${e.iteration}`); },
  });
  const files = [...changed.keys()];
  const meta = {
    protocol: session.protocol,
    provider: session.provider || null,
    model: session.model || null,
    aiCalls: session.aiCalls,
    toolCalls: session.toolCalls,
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
