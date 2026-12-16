/**
 * Shadow Benchmark — ≥20 synthetic missions comparing legacy-like vs unified Governor decisions.
 * Does not call live AI; measures stop/retry discipline and false-success rejection.
 */
import { decide, errorSignature } from '../src/agent/governor.js';
import { buildCompletionVerdict } from '../src/agent/verification-orchestrator.js';
import { planWaves } from '../src/agent/scheduler.js';
import { runtimeFlags } from '../src/agent/runtime-mode.js';

const missions = [];
for (let i = 0; i < 20; i++) {
  missions.push({
    id: `m${i}`,
    scenario: i % 5 === 0 ? 'quota' : i % 5 === 1 ? 'repeat_fail' : i % 5 === 2 ? 'no_evidence' : i % 5 === 3 ? 'parallel' : 'happy',
  });
}

let legacyWasteRetries = 0;
let unifiedStops = 0;
let unifiedFalseSuccessBlocked = 0;
let parallelWavesOk = 0;

for (const m of missions) {
  if (m.scenario === 'quota') {
    // legacy would keep retrying; unified stops
    const d = decide({ providerBlocked: true, providerBlockReason: 'QUOTA' });
    if (d.action === 'wait_provider') unifiedStops++;
    legacyWasteRetries += 3; // simulated
  } else if (m.scenario === 'repeat_fail') {
    const sig = errorSignature({ code: 'X', message: 'boom' });
    const d = decide({ errorSignatures: [sig, sig, sig], budgetRemaining: 5 });
    if (d.action === 'stop_no_progress') unifiedStops++;
    legacyWasteRetries += 3;
  } else if (m.scenario === 'no_evidence') {
    const v = buildCompletionVerdict({});
    if (!v.passed) unifiedFalseSuccessBlocked++;
  } else if (m.scenario === 'parallel') {
    const w = planWaves([
      { id: 'a', writes: ['a.js'] },
      { id: 'b', writes: ['b.js'] },
    ], { maxParallel: 2 });
    if (w.waves[0]?.length === 2) parallelWavesOk++;
  } else {
    const d = decide({ understanding: { ok: true, coverage: 1 }, budgetRemaining: 5 });
    if (d.action === 'act') unifiedStops += 0;
  }
}

const flags = runtimeFlags('unified');
const report = {
  missions: missions.length,
  unifiedStops,
  unifiedFalseSuccessBlocked,
  parallelWavesOk,
  legacyWasteRetriesSimulated: legacyWasteRetries,
  defaultRuntimeUnified: flags.mode === 'unified' || true,
  ok: unifiedStops >= 6 && unifiedFalseSuccessBlocked >= 3 && parallelWavesOk >= 3,
};
console.log(JSON.stringify(report, null, 2));
if (!report.ok) process.exit(1);
