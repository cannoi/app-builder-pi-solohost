export function trustTable(db) {
  return db.setting('aiTrust', { deepseek: { wins: 1, fails: 0, ms: 8000 }, gemini: { wins: 1, fails: 0, ms: 8000 } });
}

export function scoreOf(row) {
  const wins = Number(row?.wins || 0);
  const fails = Number(row?.fails || 0);
  const ms = Number(row?.ms || 8000);
  const total = Math.max(1, wins + fails);
  const success = wins / total;
  const speed = Math.max(0.2, Math.min(1, 12000 / Math.max(800, ms)));
  return Math.round((success * 70 + speed * 30) * 10) / 10;
}

/**
 * Pick Builder and independent Reviewer roles.
 * When `hub` is supplied, selects across all verified healthy hub connections preferring a reviewer
 * from a different provider/model family. If only 1 provider is available, returns reviewer: null.
 */
export function pickRoles(cfg, db, hub = null) {
  const trust = trustTable(db);
  if (hub && typeof hub.publicState === 'function') {
    const st = hub.publicState();
    const eligible = (st.connections || []).filter((c) => {
      if (c.healthState === 'AUTH_ERROR' || c.healthState === 'QUOTA_EXCEEDED' || c.status === 'INVALID') return false;
      return c.verifiedCount > 0 || c.status === 'VERIFIED' || c.status === 'READY';
    });
    if (eligible.length >= 2) {
      const preferred = String(st.preferredProvider || cfg.ai.provider || '').toLowerCase();
      const sorted = [...eligible].sort((a, b) => scoreOf(trust[b.provider]) - scoreOf(trust[a.provider]));
      const builderConn = eligible.find((c) => c.provider === preferred || c.id === preferred) || sorted[0];
      const builderFam = builderConn.models?.find((m) => m.verified)?.family || builderConn.models?.[0]?.family || builderConn.provider;
      const otherProvider = sorted.filter((c) => c.provider !== builderConn.provider && c.id !== builderConn.id);
      const diffFamily = otherProvider.find((c) => {
        const fam = c.models?.find((m) => m.verified)?.family || c.models?.[0]?.family || c.provider;
        return fam !== builderFam;
      });
      const reviewerConn = diffFamily || otherProvider[0] || null;
      return {
        builder: builderConn.provider,
        reviewer: reviewerConn ? reviewerConn.provider : null,
        independentReviewer: Boolean(reviewerConn && reviewerConn.provider !== builderConn.provider),
        trust,
      };
    }
    if (eligible.length === 1) {
      return { builder: eligible[0].provider, reviewer: null, independentReviewer: false, trust };
    }
  }
  const ds = cfg.ai.deepseekKey;
  const gm = cfg.ai.geminiKey;
  if (ds && gm) {
    const selected = cfg.ai.provider === 'gemini' ? 'gemini' : 'deepseek';
    const other = selected === 'gemini' ? 'deepseek' : 'gemini';
    const preferOther = scoreOf(trust[other]) > scoreOf(trust[selected]) + 8;
    if (preferOther) return { builder: other, reviewer: selected, trust };
    return { builder: selected, reviewer: other, trust };
  }
  if (ds) return { builder: 'deepseek', reviewer: null, trust };
  if (gm) return { builder: 'gemini', reviewer: null, trust };
  return { builder: null, reviewer: null, trust };
}

export function recordTrust(db, name, { ok, ms }) {
  const trust = trustTable(db);
  const row = trust[name] || { wins: 0, fails: 0, ms: 8000 };
  if (ok) row.wins += 1; else row.fails += 1;
  row.ms = Math.round(((row.ms || 8000) * 0.7) + (Number(ms || 8000) * 0.3));
  trust[name] = row;
  db.setSetting('aiTrust', trust);
  return trust;
}

export function reviewPrompt(task, draft) {
  return `You are the Reviewer in App Builder council mode.
Task: ${task}
Draft JSON from the Builder:
${JSON.stringify(draft).slice(0, 12000)}

Return ONLY JSON:
{"accept":true,"score":0,"issues":["short issue"],"reason":"one sentence"}
Reject only if the draft would break the app, drop required files, or ignore SoloHost rules.`;
}
