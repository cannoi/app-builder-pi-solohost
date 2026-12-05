// Extends mockai.mjs with scripted AI Panel answers (planner / replanner / evaluator). Used by panel-live.mjs.
import './mockai.mjs';
import fs from 'node:fs';
const SIM = process.env.SIM_DIR || '/tmp/sim';
const base = globalThis.fetch;
const ok = (content) => new Response(JSON.stringify({ id: 'p', model: 'deepseek-v4-flash', choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content } }], usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } }), { status: 200, headers: { 'content-type': 'application/json' } });
globalThis.fetch = async (url, opts = {}) => {
  const u = String(url);
  if (/deepseek\.com\/chat/.test(u)) {
    let body = {}; try { body = JSON.parse(opts.body || '{}'); } catch {}
    const prompt = (body.messages || []).map((m) => String(m.content)).join('\n');
    const log = (kind) => fs.appendFileSync(`${SIM}/panel-ai.jsonl`, JSON.stringify({ kind, t: Date.now() }) + '\n');
    if (/Replan ONLY the remaining work/.test(prompt)) {
      log('REPLAN');
      return ok(JSON.stringify({ tasks: [{ id: 'fix_1', title: 'Sửa lỗi gốc', displayGoal: 'Sửa lỗi gốc', goal: 'Fix the root cause with a different approach and rerun checks', dependsOn: [], acceptance: ['Checks pass'] }], obsoleteTaskIds: [] }));
    }
    if (/Evaluate why this Builder mission task failed/.test(prompt)) {
      log('EVAL');
      return ok(JSON.stringify({ decision: 'replan', hint: 'Use a different approach', reason: 'Builder produced no valid change' }));
    }
    if (/Create a small, dependency-ordered Mission execution plan/.test(prompt)) {
      log('PLAN');
      return ok(JSON.stringify({ title: 'Ứng dụng quản lý việc', tasks: [
        { id: 't1', title: 'Tạo ứng dụng', displayGoal: 'Tạo app', goal: 'Create a focus timer app with a task list', dependsOn: [], acceptance: ['App starts'] },
        { id: 't2', title: 'Thêm xuất CSV', displayGoal: 'Xuất CSV', goal: 'Add CSV export of tasks', dependsOn: ['t1'], acceptance: ['Export works'] },
        { id: 't3', title: 'Kiểm thử tổng thể', displayGoal: 'QA', goal: 'Run final verification', kind: 'verify', dependsOn: ['t2'], acceptance: ['Checks pass'] },
      ] }));
    }
  }
  return base(url, opts);
};
