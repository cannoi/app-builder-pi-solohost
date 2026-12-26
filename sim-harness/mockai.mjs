import fs from 'node:fs';
/**
 * Mock AI preload for the Builder simulation harness (no real API calls).
 * Supports OpenAI-compatible `tool_calls` (write_file batch, read_file, search_replace, run_command, finish)
 * AND Gemini `generateContent` / `functionCall` compatibility.
 *
 * Scenario keys in `$SIM_DIR/scenario.json`:
 *   mode: 'good' | 'text-only' | 'stops-half' | 'json-in-text' | 'quota-429-on-model-X'
 *   quotaModel: '<model-id>'   (used when mode === 'quota-429-on-model-X' or startsWith 'quota-429-on-model-')
 *   codeMode: 'fenced' | 'truncated' | 'badjson'  (legacy JSON mode compat)
 *   omit: ['Dockerfile', ...]
 *   patch / patchSeq / seqId  (improve scenarios)
 *   delayMs / dumpKind / questions
 */
const SIM = process.env.SIM_DIR || '/tmp/sim';
const LOG = SIM + '/ai.jsonl';
let n = 0;
const turnCounters = new Map();

const scen = () => {
  try { return JSON.parse(fs.readFileSync(SIM + '/scenario.json', 'utf8')); }
  catch { return {}; }
};

function openaiTextResponse(content, model = 'deepseek-chat') {
  return new Response(JSON.stringify({
    id: `mock-${n}`,
    model,
    choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content } }],
    usage: { prompt_tokens: 120, completion_tokens: 100, total_tokens: 220 },
  }), { status: 200, headers: { 'content-type': 'application/json' } });
}

function openaiToolCallsResponse(calls, content = '', model = 'deepseek-chat') {
  return new Response(JSON.stringify({
    id: `mock-${n}`,
    model,
    choices: [{
      index: 0,
      finish_reason: 'tool_calls',
      message: {
        role: 'assistant',
        content: content || null,
        tool_calls: calls.map((c, idx) => ({
          id: `call_${n}_${idx}`,
          type: 'function',
          function: { name: c.name, arguments: JSON.stringify(c.args || {}) },
        })),
      },
    }],
    usage: { prompt_tokens: 160, completion_tokens: 240, total_tokens: 400 },
  }), { status: 200, headers: { 'content-type': 'application/json' } });
}

function geminiTextResponse(content) {
  return new Response(JSON.stringify({
    candidates: [{ content: { role: 'model', parts: [{ text: content }] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 100, totalTokenCount: 220 },
  }), { status: 200, headers: { 'content-type': 'application/json' } });
}

function geminiToolCallsResponse(calls) {
  return new Response(JSON.stringify({
    candidates: [{
      content: {
        role: 'model',
        parts: calls.map((c) => ({ functionCall: { name: c.name, args: c.args || {} } })),
      },
      finishReason: 'STOP',
    }],
    usageMetadata: { promptTokenCount: 160, candidatesTokenCount: 240, totalTokenCount: 400 },
  }), { status: 200, headers: { 'content-type': 'application/json' } });
}

function buildFiles(prompt = '', omit = []) {
  const isVi = /(?:chi tiêu|việt|sổ|công việc|quản lý|tiệm|món|thói quen|cửa hàng|tạo app|đơn giản|theo dõi)/i.test(prompt);
  const appTitle = isVi ? 'Sổ Chi Tiêu' : 'Focus Timer';
  const lang = isVi ? 'vi' : 'en';
  const files = {
    'package.json': JSON.stringify({
      name: isVi ? 'so-chi-tieu' : 'focus-timer',
      version: '1.0.0',
      type: 'module',
      scripts: { start: 'node src/server.js', test: 'node tests/api.test.js' },
    }, null, 2),
    'src/server.js': `import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.env.PORT || 8080);
const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, 'data');
const DATA_FILE = path.join(DATA_DIR, 'records.json');

function loadRecords() {
  try { return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); }
  catch { return []; }
}
function saveRecords(list) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = DATA_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(list, null, 2));
  fs.renameSync(tmp, DATA_FILE);
}
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8' };

http.createServer((req, res) => {
  const url = (req.url || '/').split('?')[0];
  if (url === '/health' || url === '/api/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, status: 'ok' }));
  }
  if (url === '/api/records' && req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify(loadRecords()));
  }
  if (url === '/api/records' && req.method === 'POST') {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      try {
        const item = JSON.parse(body || '{}');
        const title = String(item.title || '').trim().slice(0, 120);
        if (!title) { res.writeHead(400, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: '${isVi ? 'Vui lòng nhập nội dung' : 'Title is required'}' })); }
        const list = loadRecords();
        const rec = { id: Date.now(), title, amount: Number(item.amount || 0), createdAt: new Date().toISOString() };
        list.push(rec);
        saveRecords(list);
        res.writeHead(201, { 'content-type': 'application/json' });
        res.end(JSON.stringify(rec));
      } catch {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid JSON' }));
      }
    });
    return;
  }
  const safeRel = (url === '/' ? 'index.html' : url.replace(/^\\/+/, '')).replace(/\\.\\./g, '');
  const filePath = path.join(ROOT, 'public', safeRel);
  fs.readFile(filePath, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'content-type': MIME[path.extname(filePath)] || 'application/octet-stream' });
    res.end(data);
  });
}).listen(PORT, '0.0.0.0', () => console.log('listening', PORT));
`,
    'public/index.html': `<!doctype html>
<html lang="${lang}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>${appTitle}</title>
  <link rel="stylesheet" href="styles.css">
</head>
<body>
  <main class="shell">
    <header class="hero">
      <h1>${appTitle}</h1>
      <p class="subtitle">${isVi ? 'Ghi nhanh thu chi gia đình và theo dõi tổng mỗi ngày.' : 'Track focus sessions and daily tasks cleanly.'}</p>
      <div class="lang-switch"><button id="langToggle" type="button" data-i18n="langToggle">${isVi ? 'EN' : 'VI'}</button></div>
    </header>
    <section class="card">
      <form id="recordForm" class="form-grid">
        <label for="titleInput">${isVi ? 'Khoản chi / ghi chú' : 'Task title'}</label>
        <input id="titleInput" name="title" placeholder="${isVi ? 'Ví dụ: Mua rau 50k' : 'New task'}" required>
        <label for="amountInput">${isVi ? 'Số tiền' : 'Minutes / Amount'}</label>
        <input id="amountInput" name="amount" type="number" min="0" value="0">
        <button id="submitBtn" type="submit">${isVi ? 'Lưu lại' : 'Save'}</button>
      </form>
    </section>
    <section class="card">
      <h2>${isVi ? 'Danh sách gần đây' : 'Recent items'}</h2>
      <ul id="recordList"><li class="empty">${isVi ? 'Chưa có dữ liệu nào. Hãy thêm mục đầu tiên ở trên.' : 'No items yet. Add one above.'}</li></ul>
    </section>
  </main>
  <script src="app.js"></script>
</body>
</html>`,
    'public/styles.css': `:root{--bg:#f7f5f0;--surface:#ffffff;--text:#1e293b;--muted:#64748b;--primary:#0f766e;--primary-text:#ffffff;--border:#e2e8f0;--radius:14px}
*{box-sizing:border-box}
body{margin:0;font-family:system-ui,-apple-system,sans-serif;font-size:16px;line-height:1.5;background:var(--bg);color:var(--text)}
.shell{max-width:720px;margin:0 auto;padding:20px;display:grid;gap:16px}
.hero{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:8px}
.subtitle{margin:0;color:var(--muted);width:100%}
.card{background:var(--surface);border:1px solid var(--border);border-radius:var(--radius);padding:18px;box-shadow:0 2px 8px rgba(15,23,42,.05)}
.form-grid{display:grid;gap:10px}
label{font-weight:600}
input,button{min-height:44px;font-size:16px;border-radius:10px;padding:10px 14px}
input{border:1px solid var(--border);background:#fff;color:var(--text)}
button{border:none;background:var(--primary);color:var(--primary-text);font-weight:600;cursor:pointer}
ul{list-style:none;padding:0;margin:0;display:grid;gap:8px}
li{padding:10px 12px;border:1px solid var(--border);border-radius:10px;display:flex;justify-content:space-between}
@media(max-width:640px){.shell{padding:12px}}`,
    'public/app.js': `const i18n = {
  vi: { empty: 'Chưa có dữ liệu nào. Hãy thêm mục đầu tiên ở trên.', langToggle: 'EN' },
  en: { empty: 'No items yet. Add one above.', langToggle: 'VI' },
};
let curLang = '${lang}';
function esc(s){return String(s||'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));}
async function loadRecords(){
  const res = await fetch('/api/records');
  const list = await res.json();
  const ul = document.getElementById('recordList');
  if(!list.length){ ul.innerHTML = '<li class="empty">'+esc(i18n[curLang].empty)+'</li>'; return; }
  ul.innerHTML = list.map(x=>'<li><span>'+esc(x.title)+'</span><strong>'+Number(x.amount||0)+'</strong></li>').join('');
}
document.getElementById('recordForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const title = document.getElementById('titleInput').value.trim();
  const amount = Number(document.getElementById('amountInput').value || 0);
  if(!title) return;
  await fetch('/api/records', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title, amount }) });
  document.getElementById('titleInput').value = '';
  loadRecords();
});
document.getElementById('langToggle').addEventListener('click', () => {
  curLang = curLang === 'vi' ? 'en' : 'vi';
  document.documentElement.lang = curLang;
  document.getElementById('langToggle').textContent = i18n[curLang].langToggle;
  loadRecords();
});
loadRecords();`,
    'tests/api.test.js': `import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
test('health returns 200', async () => {
  const port = String(20000 + Math.floor(Math.random() * 10000));
  const p = spawn(process.execPath, ['src/server.js'], { env: { ...process.env, PORT: port } });
  try {
    let ok = false;
    for (let i = 0; i < 20; i++) {
      try { const r = await fetch('http://127.0.0.1:' + port + '/health'); if (r.ok) { ok = true; break; } } catch {}
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.equal(ok, true);
  } finally {
    p.kill('SIGTERM');
  }
});`,
    Dockerfile: 'FROM node:22-alpine\nWORKDIR /app\nCOPY . .\nEXPOSE 8080\nCMD ["node","src/server.js"]\n',
    'docker-compose.yml': 'services:\n  app:\n    image: paf-app:latest\n    ports:\n      - "127.0.0.1:8080:8080"\n    labels:\n      pi.ui.primary: "true"\n',
    'config_options.yml': 'version: 1\nfields: []\nfixed_values: []\n',
    '.gitignore': 'node_modules\n.env\n',
    '.env.example': 'PORT=8080\n',
    'README.md': `# ${appTitle}\n${isVi ? 'Ứng dụng quản lý chi tiêu gia đình đơn giản.' : 'A simple focus timer and task app.'}\n`,
    'INSTALL.md': '# Install\nUse SoloHost.\n',
    'CHANGELOG.md': '# Changelog\n- 1.0.0 initial release\n',
  };
  const out = {};
  for (const [k, v] of Object.entries(files)) {
    if (!(omit || []).includes(k)) out[k] = v;
  }
  return { files: out, isVi, appTitle };
}

const realFetch = globalThis.fetch;
globalThis.fetch = async (url, opts = {}) => {
  const u = String(url);
  if (!/deepseek\.com|generativelanguage|mock-ai/.test(u)) return realFetch(url, opts);
  const isGemini = /generativelanguage/.test(u);

  if (/\/models(\?|$)/.test(u) && (!opts.method || opts.method === 'GET')) {
    return new Response(JSON.stringify({
      data: [{ id: 'deepseek-chat' }, { id: 'deepseek-v4-flash' }],
      models: [
        { name: 'models/gemini-2.5-pro', supportedGenerationMethods: ['generateContent'] },
        { name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent'] },
      ],
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  }

  let body = {};
  try { body = JSON.parse(opts.body || '{}'); } catch {}
  const model = body.model || (isGemini ? (u.match(/models\/([^:]+)/)?.[1] || 'gemini-2.5-pro') : 'deepseek-chat');
  const msgs = body.messages || [];
  const prompt = isGemini
    ? JSON.stringify(body.contents || [])
    : msgs.map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))).join('\n');
  const hasTools = Boolean((Array.isArray(body.tools) && body.tools.length > 0) || (Array.isArray(body.tools?.[0]?.functionDeclarations) && body.tools[0].functionDeclarations.length > 0));

  const S = scen();
  n += 1;

  // Scenario: quota-429-on-model-X
  const quotaTarget = S.quotaModel || (String(S.mode || '').startsWith('quota-429-on-model-') ? String(S.mode).slice('quota-429-on-model-'.length) : '');
  if (quotaTarget && model.toLowerCase().includes(quotaTarget.toLowerCase())) {
    fs.appendFileSync(LOG, JSON.stringify({ n, t: new Date().toISOString(), kind: 'QUOTA_429', model }) + '\n');
    return new Response(JSON.stringify({ error: { message: 'Rate limit exceeded for model ' + model } }), {
      status: 429,
      headers: { 'content-type': 'application/json', 'retry-after': '2' },
    });
  }

  const sendText = (txt) => (isGemini ? geminiTextResponse(txt) : openaiTextResponse(txt, model));
  const sendTools = (calls, txt = '') => (isGemini ? geminiToolCallsResponse(calls) : openaiToolCallsResponse(calls, txt, model));

  if (S.delayMs) await new Promise((r) => setTimeout(r, S.delayMs));

  let kind = 'UNKNOWN';
  if (/Reply with exactly: OK/.test(prompt)) {
    kind = 'PROBE';
    fs.appendFileSync(LOG, JSON.stringify({ n, kind, model }) + '\n');
    return sendText('OK');
  }

  if (/first-message router/.test(prompt)) {
    kind = 'ROUTER';
    fs.appendFileSync(LOG, JSON.stringify({ n, kind, model }) + '\n');
    return sendText(JSON.stringify({ route: 'build', reply: '', reason: 'clear build request' }));
  }

  if (/COMBINED ANALYSIS \+ PLAN/i.test(prompt)) {
    kind = 'ANALYSIS+PLAN';
    const isVi = /(?:chi tiêu|việt|sổ|công việc|quản lý|tiệm|món|thói quen|cửa hàng|tạo app|đơn giản|theo dõi)/i.test(prompt);
    const analysis = {
      name: isVi ? 'Sổ Chi Tiêu' : 'Focus Timer',
      slug: isVi ? 'so-chi-tieu' : 'focus-timer',
      summary: isVi ? 'Ứng dụng ghi chép chi tiêu gia đình đơn giản.' : 'A focus timer with a task list.',
      domain: isVi ? 'finance' : 'productivity',
      primary_job: isVi ? 'Ghi nhanh khoản thu chi hàng ngày' : 'Track a focus session and tasks',
      primary_action: isVi ? 'Thêm khoản chi' : 'Add task',
      target_users: [isVi ? 'gia đình' : 'students'],
      core_features: isVi ? ['Thêm khoản chi', 'Xem danh sách', 'Tính tổng'] : ['timer', 'tasks'],
      optional_features: [],
      entities: [{ name: 'record', fields: ['id', 'title', 'amount', 'createdAt'] }],
      recommended_stack: { language: 'javascript', runtime: 'node', framework: 'none', database: 'json', frontend: 'static-html' },
      risks: [],
      questions: S.questions || [],
      estimated_complexity: 'low',
    };
    const plan = {
      name: analysis.name,
      summary: analysis.summary,
      user_flow: ['open', 'add', 'review'],
      screens: [{ id: 'home', title: isVi ? 'Trang chính' : 'Home', purpose: analysis.summary }],
      user_stories: [isVi ? 'Người dùng có thể thêm khoản chi mới' : 'As a user, I can add a task'],
      acceptance_checks: ['Health OK', 'Primary action works', 'Empty state visible'],
      features: [{ name: isVi ? 'Ghi thu chi' : 'Tasks', included: true, why: 'core' }],
      architecture: { style: 'single-container', components: ['web-ui', 'api'] },
      data_model: [{ entity: 'record', fields: ['id', 'title', 'amount', 'createdAt'] }],
      security_model: ['validate input'],
      testing_strategy: ['health test'],
      deployment_strategy: ['docker'],
      decisions: [],
      complexity: 'low',
    };
    fs.appendFileSync(LOG, JSON.stringify({ n, kind, model }) + '\n');
    return sendText(JSON.stringify({ analysis, plan }));
  }

  if (/Analyze this app idea|analyzing an app idea/i.test(prompt)) {
    kind = 'ANALYSIS';
    const isVi = /(?:chi tiêu|việt|sổ|công việc|quản lý|tiệm|món|thói quen|cửa hàng|tạo app|đơn giản|theo dõi)/i.test(prompt);
    fs.appendFileSync(LOG, JSON.stringify({ n, kind, model }) + '\n');
    return sendText(JSON.stringify({
      name: isVi ? 'Sổ Chi Tiêu' : 'Focus Timer',
      slug: isVi ? 'so-chi-tieu' : 'focus-timer',
      summary: isVi ? 'Ứng dụng ghi chép chi tiêu gia đình đơn giản.' : 'A focus timer with a task list.',
      target_users: [isVi ? 'gia đình' : 'students'],
      core_features: isVi ? ['Thêm khoản chi', 'Xem danh sách'] : ['timer', 'tasks'],
      optional_features: [],
      recommended_stack: { language: 'javascript', runtime: 'node', framework: 'none', database: 'json', frontend: 'static-html' },
      risks: [],
      questions: S.questions || [],
      estimated_complexity: 'low',
    }));
  }

  if (/Create a (?:COMPLETE mini-)?product plan/i.test(prompt)) {
    kind = 'PLAN';
    fs.appendFileSync(LOG, JSON.stringify({ n, kind, model }) + '\n');
    return sendText(JSON.stringify({
      name: 'Focus Timer',
      summary: 'Timer + tasks',
      user_flow: ['open', 'start'],
      features: [{ name: 'tasks', included: true }],
      screens: [{ id: 'home', title: 'Home', purpose: 'main' }],
      architecture: { style: 'single-container', components: ['web-ui', 'api'] },
      data_model: [{ entity: 'record', fields: ['id', 'title'] }],
      security_model: ['validate input'],
      testing_strategy: ['health test'],
      deployment_strategy: ['docker'],
      decisions: [],
      complexity: 'low',
    }));
  }

  // Tool-mode agent create/edit/repair
  if (hasTools && /TOOL MODE|EDIT \/ IMPROVE TASK|REPAIR TASK/i.test(prompt)) {
    kind = 'AGENT_TOOLS';
    const turnKey = `${S.seqId || 'default'}:${/TOOL MODE/.test(prompt) ? 'create' : 'edit'}`;
    const hasHistory = /TOOL HISTORY/.test(prompt);
    const iterMatch = prompt.match(/Iteration\s+(\d+)\//i);
    const iter = iterMatch ? Number(iterMatch[1]) : ((turnCounters.get(turnKey) || 0) + 1);
    turnCounters.set(turnKey, iter);

    const mode = String(S.mode || 'good');
    fs.appendFileSync(LOG, JSON.stringify({ n, kind, mode, iter, model, hasHistory }) + '\n');

    if (mode === 'text-only') {
      return sendText('Tôi đã hiểu ý tưởng của bạn và đang chuẩn bị viết mã nguồn...');
    }

    if (mode === 'json-in-text') {
      const built = buildFiles(prompt, S.omit || []);
      const actions = Object.entries(built.files).map(([p, content]) => ({ tool: 'write_file', args: { path: p, content } }));
      return sendText(JSON.stringify({ toolCalls: actions.slice(0, 6) }));
    }

    if (mode === 'stops-half') {
      if (iter === 1) {
        const built = buildFiles(prompt, S.omit || []);
        const half = Object.entries(built.files).slice(0, 2).map(([p, content]) => ({ name: 'write_file', args: { path: p, content } }));
        return sendTools(half);
      }
      return sendText('Tạm dừng ở đây, chưa viết xong giao diện.');
    }

    // Good mode
    if (/TOOL MODE/.test(prompt)) {
      const built = buildFiles(prompt, S.omit || []);
      const entries = Object.entries(built.files);
      if (iter === 1) {
        return sendTools(entries.slice(0, 6).map(([p, content]) => ({ name: 'write_file', args: { path: p, content } })));
      }
      if (iter === 2 && entries.length > 6) {
        return sendTools(entries.slice(6).map(([p, content]) => ({ name: 'write_file', args: { path: p, content } })));
      }
      return sendTools([{
        name: 'finish',
        args: { summary: built.isVi ? 'Đã tạo xong ứng dụng và kiểm tra hoạt động.' : 'Created the app and verified health.' },
      }]);
    }

    // Good edit/repair mode
    if (iter === 1) {
      return sendTools([{ name: 'list_files', args: {} }]);
    }
    return sendTools([{ name: 'finish', args: { summary: 'Đã hoàn tất kiểm tra và cập nhật.' } }]);
  }

  // Legacy JSON codegen path (if ever called)
  if (/Generate a complete small production-ready application|PHASE [123]\/3\s+—/.test(prompt)) {
    kind = 'CODE';
    const built = buildFiles(prompt, S.omit || []);
    const list = Object.entries(built.files).map(([p, content]) => ({ path: p, content }));
    let out = JSON.stringify({ files: list, notes: 'ok' });
    if (S.codeMode === 'fenced') out = 'Here is your app:\n```json\n' + out + '\n```\nLet me know!';
    if (S.codeMode === 'truncated') out = out.slice(0, Math.floor(out.length * 0.7));
    if (S.codeMode === 'badjson') out = out.replace(/"notes":"ok"/, '"notes":"ok",');
    fs.appendFileSync(LOG, JSON.stringify({ n, kind, model }) + '\n');
    return sendText(out);
  }

  if (/SAFE REPAIR|\[ACTION:/.test(prompt)) {
    kind = 'PATCH';
    globalThis.__pc = globalThis.__pc || {};
    let h = S.patch;
    if (Array.isArray(S.patchSeq)) {
      const k = S.seqId || 'x';
      const i = globalThis.__pc[k] || 0;
      globalThis.__pc[k] = i + 1;
      h = S.patchSeq[Math.min(i, S.patchSeq.length - 1)];
    }
    const out = typeof h === 'string' ? h : JSON.stringify(h || { root_cause: 'n/a', files: [], explanation: 'no change' });
    fs.appendFileSync(LOG, JSON.stringify({ n, kind, model }) + '\n');
    return sendText(out);
  }

  if (/Describe this project|description/i.test(prompt) && /release|store/i.test(prompt)) {
    kind = 'DESC';
    fs.appendFileSync(LOG, JSON.stringify({ n, kind, model }) + '\n');
    return sendText(JSON.stringify({ description: 'Simple app for daily use.' }));
  }

  fs.appendFileSync(LOG, JSON.stringify({ n, kind, model, head: prompt.slice(0, 90).replace(/\n/g, ' ') }) + '\n');
  return sendText(JSON.stringify({ ok: true }));
};
