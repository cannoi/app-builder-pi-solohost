(function (global) {
  const PRIMARY_LOCALES = ['en', 'vi', 'id', 'fil', 'es', 'pt-BR', 'hi', 'ar', 'tr'];
  const SECONDARY_LOCALES = ['zh', 'ja', 'ko', 'fr', 'de'];
  const SUPPORTED = [...PRIMARY_LOCALES, ...SECONDARY_LOCALES];
  const RTL_LOCALES = new Set(['ar', 'he', 'fa', 'ur']);

  const SHORT_LABELS = {
    en: 'EN',
    vi: 'VI',
    id: 'ID',
    fil: 'FIL',
    es: 'ES',
    'pt-BR': 'PT-BR',
    hi: 'HI',
    ar: 'AR',
    tr: 'TR',
    zh: '中文',
    ja: '日本語',
    ko: '한국어',
    fr: 'FR',
    de: 'DE',
  };

  // English fallback baseline so initial paint never flashes raw i18n keys.
  // All non-English catalogs are lazy-loaded on demand from /locales/<locale>.json.
  const enBaseline = {
    // Settings wizard (st.*) — human-readable labels for everyday users
    "st.statusReady": "Ready",
    "st.title": "Settings",
    "st.aiTitle": "AI",
    "st.noKeyAi": "I don't have a key yet →",
    "st.autoModelNote": "Just paste your API key. The app automatically picks the best working model for your account. If one provider runs out of balance, it switches to another connected key.",
    "st.wizardStep1": "1. Choose a provider",
    "st.wizardStep2": "2. Get your API key",
    "st.wizardStep3": "3. Paste key & test",
    "st.provider": "Provider",
    "st.apiKey": "API key",
    "st.pasteKey": "Paste API key",
    "st.baseUrl": "Base URL",
    "st.ghTitle": "GitHub",
    "st.noKeyGh": "I don't have a key yet →",
    "st.ghOwner": "Username / organization",
    "st.ghToken": "Token",
    "st.save": "Save",
    "st.moreOptions": "More options",
    "st.openCatalog": "AI provider list",
    "st.openRouting": "Routing, backup & multiple keys",
    "st.openHealth": "Connection status & usage",
    "st.feedbackAndLogs": "Feedback & system logs",

    "qa.versions": "🕘 Versions",
    "qa.verdict.pass": "Passed",
    "qa.verdict.fail": "Failed",
    "qa.verdict.blocked": "Blocked",
    "qa.verdict.not_tested": "Not tested",
    "qa.verdict.incomplete": "Incomplete",
    "qa.origin.app": "Application",
    "qa.origin.third_party": "Third-party service",
    "qa.origin.environment": "Environment",
    "qa.origin.provider": "AI provider",
    "qa.origin.qa_harness": "QA test harness",
    "qa.dark_mode.title": "Dark mode verification",
    "qa.dark_mode.passed": "Dark mode toggle, contrast, and persistence passed.",
    "qa.dark_mode.missing_toggle": "No visible dark mode toggle button was found.",
    "qa.dark_mode.no_change": "Clicking the theme toggle did not change the page appearance.",
    "qa.dark_mode.low_contrast": "Text contrast is below the 4.5:1 readability threshold.",
    "qa.dark_mode.not_persisted": "Selected theme was not kept after reloading the page.",
    "qa.repair.diff_guard_blocked": "Repair blocked because it weakened validation, auth, or test checks.",
    "versions.title": "🕘 Versions",
    "versions.hint": "A clean copy of your app is saved before every plan runs. Open a version to see what you asked for, or restore it.",
    "versions.empty": "No versions yet. One is saved automatically before each plan runs.",
    "versions.needProject": "Open or create an app first.",
    "versions.saveNow": "💾 Save version now",
    "versions.saved": "Version saved.",
    "versions.loading": "Loading versions…",
    "versions.initial": "Initial version",
    "versions.beforePlan": "Before plan",
    "versions.manual": "Saved by you",
    "versions.beforeRestore": "Before restore",
    "versions.requested": "What you asked for",
    "versions.noPrompt": "No request was recorded for this version.",
    "versions.files": "files",
    "versions.copy": "Copy request",
    "versions.copied": "Copied.",
    "versions.restore": "↩ Restore this version",
    "versions.delete": "🗑 Delete",
    "versions.confirmRestore": "Restore this version? Your current app is saved as a new version first, so you can undo this.",
    "versions.confirmDelete": "Delete this version permanently? This cannot be undone.",
    "versions.restored": "Version restored.",
    "versions.deleted": "Version deleted.",
    "versions.error": "Something went wrong. Please try again.",
    "fault.labelWhat": "What failed",
    "fault.labelOrigin": "Where",
    "fault.labelTried": "What was tried",
    "fault.labelCheckpoint": "Checkpoint",
    "fault.labelAction": "Next step",
    "fault.checkpointSafe": "Preserved safely",
    "fault.origin.provider": "AI provider",
    "fault.origin.tool": "Builder tool",
    "fault.origin.product": "Generated app",
    "fault.origin.preview": "Live preview",
    "fault.origin.builder": "Builder runtime",
    "fault.origin.env": "Host environment",
    "fault.origin.state": "Local database",
    'project.newApp': 'New app',
    'err.techDetails': 'Technical details',
    'chat.placeholder': 'Describe the app you want to create or the changes you need...',
    'chat.hint': '1 Idea → 2 Plan or Send → 3 Publish. I keep the next step visible.',
    'ai.autoLabel': 'All AI',
    'ai.autoDesc': 'Automatically picks the best tool-capable model in scope',
    'ai.autoProviderLabel': 'Provider scope',
    'ai.allProvidersOpt': 'All connected providers (Auto)',
    'ai.allProvidersFilter': 'All providers',
    'ai.freeOptimizeTitle': 'Optimize for free account',
    'ai.freeOptimizeHint': 'Prioritizes free quota & tool-calling models. Never falls back to paid models.',
    'ai.freeShortTag': 'Free',
    'ai.advancedRouting': 'Advanced options',
    'ai.allowCrossProvider': 'Allow switching to another connected provider if quota runs out',
    'ai.toolsSupported': 'Tools',
    'ai.connConnected': 'Connected',
    'ai.connDegraded': 'Limited',
    'ai.connOffline': 'Not connected',
    'ai.mode.autoReady': "Ready. The app automatically chooses the best tool-capable model in your selected scope.",
    'ai.mode.autoTitle': "Auto",
    'ai.mode.autoDesc': "Best for task",
    'ai.mode.autoShort': "Best for task",
    'ai.mode.manualTitle': "Select Model",
    'ai.mode.manualDesc': "Exact model",
    'ai.mode.explainAuto': "Automatically picks the best tool-capable model in your selected scope.",
    'ai.mode.explainManual': "Uses the exact provider and model you select. Stops safely if it fails.",
    'ai.mode.pickHint': "Select an exact provider and model below to lock it.",
    'ai.mode.autoNotice': "AI mode: Auto — best available tool-capable model in scope.",
    'ai.mode.stripLabel': "How should AI pick models?",
    'ai.pickFromList': "Choose exact provider & model",
    'ai.pickFromListOptional': "Optional: lock a specific model",
    'ai.tierFast': "Fast",
    'ai.tierBalanced': "Balanced",
    'ai.tierStrong': "Strong",
    'ai.metaFree': "no charge",
    'ai.showMoreModels': "Show more models ({n})",
    'ai.showLessModels': "Show fewer models",
    'ai.recommendedModels': "Recommended for you",
    'ai.autoTier.label': "Quality priority",
    'ai.autoTier.medium': "Saver — prefer free / light",
    'ai.autoTier.strong': "Balanced (recommended)",
    'ai.autoTier.max': "Strongest available",
    'ai.manageLabel': '＋ Add / manage AI…',
    'ai.searchPlaceholder': 'Search model or provider…',
    'ai.noModelsMatch': 'No models match your search.',
    'ai.noConnectedKeys': 'Connect an API key in Settings to list models.',
    'ai.lockedBadge': 'Locked',
    'ai.tierS': 'Flagship',
    'ai.tierA': 'Strong',
    'ai.tierB': 'Balanced',
    'ai.tierC': 'Light',
    'ai.statusVerified': 'Verified',
    'ai.statusReady': 'Ready',
    'ai.statusCooling': 'Cooldown',
    'ai.modelLockedNotice': 'Locked to {model}. Only this model will be used; if it runs out of quota or errors, work stops safely with a clear report.',
    'ai.modelAutoNotice': 'AI Model: Auto (automatically uses the strongest available model).',
    'ai.modelSwitchError': 'Could not switch AI model: {error}',
    'ai.lockedQuotaStopped': 'Selected model ({model}) ran out of quota or balance.',
    'ai.lockedRateLimitStopped': 'Selected model ({model}) hit its rate limit.',
    'ai.lockedAuthStopped': 'The API key for selected model ({model}) is invalid or missing.',
    'ai.lockedUnavailableStopped': 'Selected model ({model}) is unavailable or does not support required tools.',
    'ai.lockedFailedStopped': 'Selected model ({model}) stopped safely due to an error.',
    'ai.lockedHintNext': 'No fallback model was used. Pick another model or switch back to Auto to continue.',
    'ai.refreshModels': 'Refresh latest models from API keys',
    'ai.refreshingModels': 'Fetching latest models from your API keys…',
    'ai.refreshDone': 'Updated {count} models from {checked} key(s).',
    'ai.refreshNoKeys': 'No connected API keys to refresh.',
    'ai.refreshError': 'Could not refresh models: {error}',
    'ai.modelCount': '{count} models',
    'ai.addModelBtn': '＋ Add model',
    'ai.addModelTitle': 'Add model',
    'ai.editModelTitle': 'Edit model',
    'ai.editModelAria': 'Edit model',
    'ai.modelIdPlaceholder': 'Model ID (e.g. gemini-2.5-pro)',
    'ai.modelNamePlaceholder': 'Display name (optional)',
    'ai.saveAndUseModel': 'Save & use',
    'ai.deleteModel': 'Delete',
    'ai.cancel': 'Cancel',
    'ai.quickAddModel': '＋ Add "{model}" manually',
    'ai.manualTag': 'Manual',
    'ai.modelSavedNotice': 'Saved & locked to {model}.',
    'ai.modelDeletedNotice': 'Removed {model} from list.',
    'ai.modelIdRequired': 'Please enter a model ID.',
    'ai.modelSaveError': 'Could not save model: {error}',
    'st.noProviderConnected': 'No AI provider connected yet.',
    'qa.run': '▶ Run',
    'qa.publish': '🚀 Publish',
    'more.title': 'More',
    'more.zip': '⬇ Download ZIP',
    'more.import': '⬆ Import ZIP',
    'more.compareImport': '📋 Compare import',
    'more.sandbox': '🧪 Sandbox',
    'more.scriptRun': '📦 Run script on PC',
    'more.scriptGithub': '⬆ GitHub push script',
    'more.rollback': '↩ Undo',
    'more.deleteProject': '🗑 Delete app',
    'project.deleteConfirmTitle': 'Delete "{name}"?',
    'project.deleteConfirmBody': 'This removes the app from your active list (source files are archived safely on disk).',
    'project.deleteConfirmBtn': '🗑 Confirm delete',
    'project.deleted': 'App deleted from your list.',
    'welcome.title': 'What would you like to build?',
    'welcome.body': 'Describe your idea in your own words. AI will help you turn it into a working app. No coding experience needed.',
    'welcome.idea': '💡 Try a sample idea',
    'welcome.import': '📦 Import an existing project (ZIP or GitHub)',
    'welcome.connectAiPrompt': "Connect an AI key when you're ready to build — your idea stays right in the chat box.",
    'welcome.connectAiBtn': '⚙ Connect AI',
    'welcome.github': '🔗 Paste GitHub link',
    'welcome.settings': '⚙ Connect AI',
    'welcome.chip': '💡 Sample idea',
    'welcome.ideaText': 'Build a family expense tracker with categories and monthly budget charts',
    'welcome.chipText': 'Build a family expense tracker with categories and monthly budget charts',
    'welcome.sample.1': 'Build a family expense tracker with categories and monthly budget charts',
    'welcome.sample.2': 'Build a garden and farm journal with watering schedules and harvest logs',
    'welcome.sample.3': 'Build an event and wedding planner with guest list, RSVP tracking, and budget',
    'welcome.sample.4': 'Build a photographer portfolio with a curated photo gallery and booking inquiry form',
    'welcome.sample.5': 'Build a small cafe and shop order board with product menu, cart, and daily sales total',
    'welcome.sample.6': 'Build a study flashcard app with practice mode and progress tracking',
    'msg.needApp': 'Open or create an app first.',
    'msg.startIdea': 'Start with your app idea in the chat. I will create the project first.',
    'remote.title': 'Remote access',
    'remote.hide': 'Hide',
    'remote.show': 'Show',
    'remote.save': 'Save URL',
    'remote.copy': 'Copy URL',
    'remote.genPass': 'Create password',
    'top.settings': 'Settings',
    'brand.tagline': 'Pi SoloHost ( idea in app out )',
    'pill.ready': 'Ready',
    'msg.busy': 'Wait for the current step to finish…',
    'msg.runTip': 'Tip: open ⋯ and choose Sandbox if preview fails — that separates Builder/preview issues from your app.',
    'msg.zipPrep': 'Preparing a ZIP of your app…',
    'msg.zipNeedApp': 'Create an app first, then download ZIP.',
    'msg.typeRequest': 'Type your request in the chat box.',
    'msg.repoExists': 'This GitHub repository already has content. Overwrite or cancel?',
    'msg.overwrite': 'Overwrite',
    'msg.cancel': 'Cancel',
    'msg.needsAiKey': 'Add an AI key in ⚙ Settings (Gemini default) to let AI repair this.',
    'preview.notice': "Docker isn't available in preview — running isolated native/Node preview. For full Docker containers, use 📦 Run script on PC or Publish to SoloHost.",
    'preview.pickElement': 'Pick',
    'preview.pickHint': 'Click or tap any button, text, or section on the app to select it.',
    'preview.pickCancel': 'Cancel',
    'preview.pickNoApp': 'Open or create an app first to pick an element.',
    'preview.selectedPrefix': 'Selected:',
    'preview.changePlaceholder': 'Describe what to change for the selected element…',
    'preview.emptyTitle': 'Live Preview',
    'preview.emptyBody': 'Describe your app idea in chat to preview it live here. Use Pick to tap any part you want to change.',
    'settings.madeBy': 'Show "Made with App Builder" logo badge in apps',
    'composer.templatesToggle': 'TEMP ON/OFF — templates for new apps',
    'lang.moreGroup': 'More languages',
    'solohost.fields.title': 'Choose SoloHost install fields',
    'solohost.fields.subtitle': 'Choose what SoloHost asks when starting this app (or hardcode defaults so users skip setup):',
    'solohost.fields.defaults': 'All defaults (no prompts)',
    'solohost.fields.auth': 'Login password only',
    'solohost.fields.full': 'Full form',
    'solohost.fields.custom': 'Custom fields…',
    'solohost.fields.keep': 'Ask on start',
    'solohost.fields.fixed': 'Fixed value',
    'solohost.fields.omit': 'Skip / hide',
    'solohost.fields.fixedPlaceholder': 'Fixed value (blank = default)',
    'solohost.fields.saveCustom': 'Save & build 2 SoloHost files',
    'solohost.fields.loading': 'Loading app fields…',
    'solohost.fields.loadError': 'Could not load fields',
    'solohost.fields.summary': 'SoloHost startup form will ask {n} field(s). Fixed fields are hardcoded in docker-compose.yml.',
    'solohost.fields.saved': 'Saved install fields ({mode}). Generating docker-compose.yml & config_options.yml…',
    'acceptance.title': '🎯 Acceptance criteria',
    'acceptance.passed': 'Verified',
    'acceptance.failed': 'Needs fix',
    'alternatives.title': '💡 Optimal next options',
    'alternatives.apply': 'Try this option',
    'orch.title': '🧩 Agent Orchestrator · Fix Checklist',
    'orch.running': 'Running',
    'orch.done': 'Done',
    'orch.failed': 'Needs review',
    'orch.skipped': 'Skipped',
    'orch.pending': 'Queued',
    'verify.title': 'Verification status',
    'verify.static': 'Static',
    'verify.tests': 'Unit / API tests',
    'verify.build': 'Build',
    'verify.runtime': 'Preview',
    'verify.browser': 'Browser QA',
    'verify.acceptance': 'Acceptance',
    'verify.pass': 'PASS',
    'verify.fail': 'FAIL',
    'verify.timeout': 'TIMEOUT',
    'verify.partial': 'PARTIAL',
    'verify.warning': 'WARNING',
    'verify.notAvailable': 'NOT AVAILABLE',
    'verify.notTested': 'NOT TESTED',
    'panel.title': '✦ AI Coordinator',
    'panel.tab.chat': 'Chat',
    'panel.tab.plan': 'Plan',
    'panel.tab.files': 'Files',
    'panel.tab.memory': 'Memory',
    'panel.tab.feedback': 'Feedback',
    'panel.tab.logs': 'Logs',
    'panel.workspace.general': 'General (New Project)',
    'panel.workspace.sync': 'Sync project',
    'panel.workspace.archived': 'Project archived/missing — history preserved read-only.',
    'panel.model.auto': 'Auto (Recommended)',
    'panel.model.followBuilder': 'Follow Builder',
    'panel.model.fallbackToggle': 'Auto fallback',
    'panel.selfAudit.summary': 'Auto-check ({mode}): {events} events analysed, {rules} active rules.',
    'panel.selfAudit.report': 'Report error',
    'panel.selfAudit.copied': 'Copied',
    'panel.selfAudit.failed': 'Could not create report',
    'panel.autonomy.label': 'Autonomy:',
    'panel.autonomy.ask': 'Ask first',
    'panel.autonomy.balanced': 'Auto quick fixes',
    'panel.autonomy.auto': 'Full auto',
    'panel.model.onlyOne': 'Only one model connected.',
    'panel.model.probeOk': 'Model ready',
    'panel.model.probeFail': 'Model error — switched or unavailable',
    'panel.chat.placeholder': 'Ask, paste long requirements, or coordinate a Mission…',
    'panel.chat.makePlan': '📋 Plan',
    'panel.files.drop': 'Drop up to 8 files (code, docs, ZIP, max 64MB) or click to choose',
    'panel.files.pastePlaceholder': 'Or paste long requirements / spec (up to 200KB)…',
    'panel.files.analyze': 'Analyze & Prepare Brief',
    'panel.files.confirmBrief': 'Confirm Brief',
    'panel.files.createMission': 'Create Mission Plan',
    'panel.files.needInput': 'Add files or paste your idea first.',
    'panel.files.analyzing': 'Reading & creating clear summary…',
    'panel.files.ready': 'Summary & options ready below.',
    'panel.files.briefTitle': 'Summary of Your Request',
    'panel.files.goalLabel': 'Main Goal',
    'panel.files.mustHaveLabel': 'Key features',
    'panel.files.clarifyTitle': 'Quick questions to make the plan better',
    'panel.files.reanalyzeWithAnswers': 'Update summary with my answers',
    'panel.files.recommended': 'Recommended',
    'panel.files.stepsCount': 'steps',
    'panel.plan.empty': 'Describe what you want to build or improve — I will turn it into a clear step-by-step plan.',
    'panel.plan.quickPlaceholder': 'e.g. Add login, dark mode, or build a simple shop app…',
    'panel.plan.quickBtn': '✨ Create Plan',
    'panel.plan.creating': 'Creating plan…',
    'panel.plan.fromFilesLink': 'Or analyze files in Files tab',
    'panel.plan.newPlanBtn': '+ New Plan',
    'panel.plan.approve': 'Approve',
    'panel.plan.approveAuto': 'Start Auto Run',
    'panel.plan.runNext': 'Run Next Step',
    'panel.plan.pause': 'Pause',
    'panel.plan.resume': 'Resume repair',
    'panel.plan.pausedTitle': 'Plan paused',
    'panel.plan.budgetHint': 'I tried two repairs without success. Choose Resume to let me try again (up to 3 times), or create a new plan.',
    'panel.plan.errorDiagnosing': 'AI Panel detected an error and is diagnosing it before continuing.',
    'panel.plan.cancel': 'Stop / Cancel',
    'panel.plan.confirmRisk': 'Confirm High-Risk Step',
    'panel.plan.decisionTitle': 'Your decision is needed',
    'panel.plan.decisionPlaceholder': 'Type your answer…',
    'panel.plan.sendAnswer': 'Send & Continue',
    'panel.plan.techDetails': 'Technical details & logs',
    'panel.plan.editPlaceholder': 'Adjust plan in plain language…',
    'panel.plan.applyEdit': 'Update Plan',
    'panel.plan.status.awaiting_approval': 'Ready to start',
    'panel.plan.status.approved': 'Approved',
    'panel.plan.status.running': 'Working…',
    'panel.plan.status.paused': 'Paused',
    'panel.plan.status.blocked': 'Needs your input',
    'panel.plan.status.done': 'Completed',
    'panel.plan.status.failed': 'Needs attention',
    'panel.plan.status.cancelled': 'Stopped',
    'panel.plan.task.pending': 'Waiting',
    'panel.plan.task.ready': 'Next',
    'panel.plan.task.running': 'Doing…',
    'panel.plan.task.passed': 'Done',
    'panel.plan.task.failed': 'Error',
    'panel.plan.task.blocked': 'Needs input',
    'panel.plan.task.skipped': 'Skipped',
    'panel.plan.task.paused': 'Paused',
    'panel.memory.profileTitle': 'User Profile',
    'panel.memory.digestTitle': 'Workspace Project Digest',
    'panel.memory.summaryTitle': 'Conversation Summary & Metrics',
    'panel.memory.simple': 'Simple (Recommended for everyone)',
    'panel.memory.technical': 'Detailed (Technical mode)',
    'panel.memory.clearBtn': 'Clear workspace memory',
    'panel.memory.clearConfirm': 'Confirm clear this workspace memory?',
    'progress.detailsShow': 'Details',
    'progress.detailsHide': 'Hide details',
    'progress.alwaysDetails': 'Always show details',
    'progress.copyLogs': 'Copy',
    'progress.copied': 'Copied',
    'progress.emptyDetails': 'No event logs recorded for this step yet.',
    'progress.partialVerified': 'Partially verified (HTTP only)',
    'progress.actionButton': 'Fix with AI',
    'progress.stage.reproduce_inspect': 'Reading project files & checking logs…',
    'progress.stage.acceptance_criteria': 'Setting check criteria…',
    'progress.stage.deterministic_check': 'Running quick setup checks…',
    'progress.stage.apply_patch': 'Applying changes to your app…',
    'progress.stage.verify_checks': 'Running safety & automated checks…',
    'progress.stage.live_browser_qa': 'Running your app to verify clicks & layout…',
    'progress.stage.finalize_or_rollback': 'Finishing up and checking results…',
    'progress.planLabel': 'Plan progress',
    'progress.stage.starting': 'Starting task…',
    'progress.stage.done': 'Completed',
    'progress.stage.failed': 'Found an issue that needs attention',
    'progress.stepsPlural.one': '{count} step',
    'progress.stepsPlural.other': '{count} steps',
    'panel.plan.status.draft': 'Draft (awaiting approval)',
    'panel.plan.status.acceptance_review': 'Acceptance review',
    'panel.plan.approveAndStart': '✓ Approve & Start',
    'panel.plan.editBtn': '✎ Edit',
    'panel.plan.qualityLabel': 'Quality',
    'panel.plan.budgetLabel': 'Est.',
    'panel.plan.specTitle': 'Plan Specification',
    'panel.plan.reqMatrixTitle': 'Requirements Matrix',
    'panel.plan.techSolutionTitle': 'Technical Solution & Architecture',
    'panel.plan.diffTitle': 'Plan changes',
    'panel.acceptance.title': 'Acceptance Review',
    'panel.acceptance.pass': 'PASS',
    'panel.acceptance.partial': 'PARTIAL',
    'panel.acceptance.fail': 'FAIL',
    'panel.acceptance.createAdjustment': 'Create Adjustment Plan',
    'panel.acceptance.acceptPartial': 'Accept Partial',
    'panel.memory.searchPlaceholder': 'Search past chats & archived decisions…',
    'panel.memory.searchBtn': 'Search',
    'panel.memory.openTopicsTitle': 'Open Topics & Archive Search',
    'panel.memory.noMatches': 'No matching archived messages found.',
    'panel.memory.noOpenTopics': 'No unresolved discussion topics in this workspace.',
    'panel.memory.projectMemoryTitle': 'Project Memory (Architecture & Decisions)',
    'panel.memory.viewMarkdown': 'Markdown',
    'panel.memory.prefsTitle': 'Cross-Project Preferences',
    'panel.memory.prefsEnabled': 'Remember cross-project style & habits',
    'panel.memory.prefsReset': 'Reset Preferences',
    'panel.memory.prefsSaved': 'Saved',
    'panel.chat.prefsApplied': 'Using preferences',
    'panel.autonomy.migratedNotice': 'Legacy auto mode migrated to Ask first — manual plan approval is always required.',
    'panel.blueprint.title': 'App Blueprint',
    'panel.blueprint.screens': 'Screens',
    'panel.blueprint.data': 'Saved data',
    'panel.blueprint.roles': 'Roles',
    'panel.blueprint.styleLabel': 'Style (0 AI)',
    'panel.blueprint.customColor': 'Primary color',
    'panel.blueprint.details': 'Technical details',
    'panel.quality.title': 'Quality Check',
    'panel.quality.details': 'Details',
  };

  const dict = { en: enBaseline };
  const inflight = {};

  function normalizeLocale(code) {
    const raw = String(code || '').trim().toLowerCase().replace(/_/g, '-');
    if (!raw) return '';
    if (raw === 'tl' || raw.startsWith('tl-') || raw === 'fil' || raw.startsWith('fil-')) return 'fil';
    if (raw === 'pt' || raw === 'pt-br' || raw.startsWith('pt-')) return 'pt-BR';
    if (raw === 'in' || raw === 'id' || raw.startsWith('id-')) return 'id';
    const primary = raw.split('-')[0];
    return SUPPORTED.find((l) => l.toLowerCase() === raw)
      || SUPPORTED.find((l) => l.toLowerCase() === primary)
      || '';
  }

  let locale = 'en';
  try {
    const saved = normalizeLocale(localStorage.getItem('paf_locale'));
    if (saved) {
      locale = saved;
    } else if (typeof navigator !== 'undefined') {
      const navLang = normalizeLocale(navigator.language || (Array.isArray(navigator.languages) ? navigator.languages[0] : ''));
      if (navLang) locale = navLang;
    }
  } catch {}

  function isRtl(loc = locale) {
    const base = String(loc || 'en').trim().toLowerCase().split(/[-_]/)[0];
    return RTL_LOCALES.has(base);
  }

  function interpolate(text, vars) {
    if (!vars || typeof vars !== 'object') return text;
    return String(text).replace(/\{(\w+)\}/g, (_, k) => (vars[k] != null ? String(vars[k]) : `{${k}}`));
  }

  function lookupKey(table, key) {
    if (!table || !key) return undefined;
    if (Object.prototype.hasOwnProperty.call(table, key) && typeof table[key] === 'string') return table[key];
    if (String(key).includes('.')) {
      const parts = String(key).split('.');
      let cur = table;
      for (const part of parts) {
        if (cur && typeof cur === 'object' && Object.prototype.hasOwnProperty.call(cur, part)) cur = cur[part];
        else { cur = undefined; break; }
      }
      if (typeof cur === 'string') return cur;
    }
    return undefined;
  }

  function t(key, vars) {
    const base = String(locale || '').split(/[-_]/)[0];
    const raw = lookupKey(dict[locale], key)
      ?? (base && base !== locale ? lookupKey(dict[base], key) : undefined)
      ?? lookupKey(dict.en, key)
      ?? key;
    return interpolate(raw, vars);
  }

  function tPlural(baseKey, count, vars = {}) {
    const n = Number(count || 0);
    let form = n === 1 ? 'one' : 'other';
    try {
      if (typeof Intl !== 'undefined' && typeof Intl.PluralRules === 'function') {
        form = new Intl.PluralRules(locale).select(n);
      }
    } catch {}
    const exactKey = `${baseKey}.${form}`;
    const otherKey = `${baseKey}.other`;
    const mergedVars = { count: n, ...vars };
    const table = dict[locale] || dict.en;
    if (table[exactKey] || dict.en[exactKey]) return t(exactKey, mergedVars);
    return t(otherKey, mergedVars);
  }

  function formatNumber(value, opts) {
    const num = Number(value);
    if (!Number.isFinite(num)) return String(value ?? '');
    try {
      return new Intl.NumberFormat(locale, opts).format(num);
    } catch {
      return String(num);
    }
  }

  function formatCurrency(value, currency = 'USD', opts = {}) {
    const num = Number(value);
    if (!Number.isFinite(num)) return String(value ?? '');
    try {
      return new Intl.NumberFormat(locale, { style: 'currency', currency, ...opts }).format(num);
    } catch {
      return `${num} ${currency}`;
    }
  }

  function formatDate(value, opts = { dateStyle: 'medium', timeStyle: 'short' }) {
    const d = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(d.getTime())) return String(value ?? '');
    try {
      return new Intl.DateTimeFormat(locale, opts).format(d);
    } catch {
      return d.toISOString();
    }
  }

  async function loadLocale(loc) {
    const norm = normalizeLocale(loc) || 'en';
    if (dict[norm] && (norm !== 'en' || dict.en.__loaded)) return dict[norm];
    if (inflight[norm]) return inflight[norm];
    if (typeof fetch !== 'function') return dict[norm] || dict.en;

    const ver = (typeof window !== 'undefined' && window.__APP_VERSION__) ? `?v=${encodeURIComponent(window.__APP_VERSION__)}` : '';
    inflight[norm] = fetch(`/locales/${encodeURIComponent(norm)}.json${ver}`)
      .then((res) => (res && res.ok ? res.json() : null))
      .then((json) => {
        if (json && typeof json === 'object') {
          dict[norm] = norm === 'en' ? Object.assign({}, enBaseline, json, { __loaded: true }) : json;
        }
        return dict[norm] || dict.en;
      })
      .catch(() => dict[norm] || dict.en)
      .finally(() => { delete inflight[norm]; });

    return inflight[norm];
  }

  function syncControls() {
    try {
      document.documentElement.lang = locale;
      document.documentElement.dir = isRtl(locale) ? 'rtl' : 'ltr';
      const btn = document.getElementById('langToggle');
      if (btn) btn.textContent = SHORT_LABELS[locale] || locale.toUpperCase();
      const sel = document.getElementById('langSelect');
      if (sel && sel.value !== locale) sel.value = locale;
    } catch {}
  }

  function dispatchLocaleEvent() {
    try {
      global.dispatchEvent(new CustomEvent('paf-locale', { detail: { locale, dir: isRtl(locale) ? 'rtl' : 'ltr' } }));
    } catch {}
  }

  function setLocale(l) {
    const next = normalizeLocale(l) || 'en';
    locale = next;
    try { localStorage.setItem('paf_locale', locale); } catch {}
    syncControls();
    if (dict[locale]) {
      apply();
      dispatchLocaleEvent();
      return Promise.resolve(dict[locale]);
    }
    apply();
    dispatchLocaleEvent();
    return loadLocale(locale).then(() => {
      if (locale === next) {
        apply();
        dispatchLocaleEvent();
      }
      return dict[next] || dict.en;
    });
  }

  function apply() {
    if (typeof document === 'undefined') return;
    document.querySelectorAll('[data-i18n]').forEach((el) => {
      const k = el.getAttribute('data-i18n');
      if (k) el.textContent = t(k);
    });
    document.querySelectorAll('[data-i18n-placeholder]').forEach((el) => {
      const k = el.getAttribute('data-i18n-placeholder');
      if (k) el.setAttribute('placeholder', t(k));
    });
    document.querySelectorAll('[data-i18n-title]').forEach((el) => {
      const k = el.getAttribute('data-i18n-title');
      if (k) el.setAttribute('title', t(k));
    });
    document.querySelectorAll('[data-i18n-label]').forEach((el) => {
      const k = el.getAttribute('data-i18n-label');
      if (k) el.setAttribute('label', t(k));
    });
    syncControls();
    const more = document.getElementById('moreMenu');
    if (more) {
      const map = {
        export: 'more.zip',
        import: 'more.import',
        'compare-import': 'more.compareImport',
        sandbox: 'more.sandbox',
        'script-run': 'more.scriptRun',
        'script-github': 'more.scriptGithub',
        rollback: 'more.rollback',
        'delete-project': 'more.deleteProject',
        support: 'more.support',
      };
      more.querySelectorAll('[data-more]').forEach((b) => {
        const key = map[b.getAttribute('data-more')];
        if (key) b.textContent = t(key);
      });
    }
  }

  function toggle() {
    const idx = PRIMARY_LOCALES.indexOf(locale);
    const next = idx >= 0 ? PRIMARY_LOCALES[(idx + 1) % PRIMARY_LOCALES.length] : PRIMARY_LOCALES[0];
    return setLocale(next);
  }

  global.pafI18n = {
    t,
    tPlural,
    formatNumber,
    formatCurrency,
    formatDate,
    isRtl,
    loadLocale,
    setLocale,
    setLocaleAsync: setLocale,
    normalizeLocale,
    getLocale: () => locale,
    get locale() { return locale; },
    apply,
    toggle,
    dict,
    primaryLocales: PRIMARY_LOCALES,
    secondaryLocales: SECONDARY_LOCALES,
    supported: SUPPORTED,
  };

  if (typeof document !== 'undefined') {
    const boot = () => {
      syncControls();
      loadLocale(locale).then(() => {
        apply();
        dispatchLocaleEvent();
      });
      document.getElementById('langToggle')?.addEventListener('click', (e) => {
        e.preventDefault();
        toggle();
      });
      document.getElementById('langSelect')?.addEventListener('change', (e) => {
        setLocale(e.target.value);
      });
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
    else boot();
  }
})(typeof window !== 'undefined' ? window : globalThis);
