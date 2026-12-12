import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  PI_COMMUNITY_LOCALES,
  defaultTwoLocales,
  detectRequestLanguage,
  applyRequirementMatrixToPlan,
} from '../src/upe/create-engine.js';
import { detectMessageLanguage, localeFromLanguage, isRtlLocale } from '../src/ai/language.js';
import { SYSTEM, codePrompt } from '../src/ai/prompts.js';
import { evaluateProductDepth } from '../src/jobs/product-checklist.js';

const PI_9_CHAT_SAMPLES = {
  en: 'Hello, can you check my recent order status?',
  vi: 'Xin chào, hãy kiểm tra giúp tôi đơn hàng mới nhất.',
  id: 'Halo, tolong cek status pesanan saya hari ini.',
  fil: 'Kumusta, pakitingnan ang aking order ngayon.',
  es: 'Hola, por favor revisa el estado de mi pedido.',
  'pt-BR': 'Olá, por favor verifique o status do meu pedido.',
  hi: 'नमस्ते, कृपया मेरे ऑर्डर की स्थिति जांचें।',
  ar: 'مرحبا، يرجى التحقق من حالة طلبي اليوم.',
  tr: 'Merhaba, lütfen sipariş durumumu kontrol edin.',
};

test('detectRequestLanguage and defaultTwoLocales cover all 9 Pi Community languages', () => {
  assert.deepEqual(PI_COMMUNITY_LOCALES, ['en', 'vi', 'id', 'fil', 'es', 'pt-BR', 'hi', 'ar', 'tr']);
  for (const [loc, sample] of Object.entries(PI_9_CHAT_SAMPLES)) {
    assert.equal(detectRequestLanguage(sample), loc, `Failed detecting ${loc}`);
  }
  assert.deepEqual(defaultTwoLocales('vi'), ['vi', 'en']);
  assert.deepEqual(defaultTwoLocales('ar'), ['ar', 'en']);
  assert.deepEqual(defaultTwoLocales('en'), ['en', 'es']);
  assert.deepEqual(defaultTwoLocales('pt-BR'), ['pt-BR', 'en']);
});

test('applyRequirementMatrixToPlan injects 9-language chat matching & 2-locale default across Pi prompts', () => {
  const { plan: chatPlan } = applyRequirementMatrixToPlan({}, 'إنشاء تطبيق دردشة مع مساعد ذكي للمتجر');
  assert.ok(
    chatPlan.acceptance_checks.some((c) => /same language as the user message/i.test(c) && /9 Pi Community/i.test(c)),
    `Missing chat language MUST rule: ${JSON.stringify(chatPlan.acceptance_checks)}`,
  );

  assert.match(SYSTEM, /2 languages by default/i);
  assert.match(SYSTEM, /Add 9 Pi languages/i);
  assert.match(SYSTEM, /machineTranslated:\s*true/i);
  const cp = codePrompt({ name: 'ShopChat', idea: 'Create a multilingual chat store' }, { screens: [], acceptance_checks: [] });
  assert.match(cp, /2 locales by default/i);
  assert.match(cp, /Add 9 Pi languages/i);
  assert.match(cp, /en, vi, id, fil, es, pt-BR, hi, ar, tr/);
});

test('generated 2-lang app + optional 9 Pi expansion + 9-language chat pass checklist and reply cleanly', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-p23-app-'));
  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  await fs.mkdir(path.join(dir, 'public', 'i18n'), { recursive: true });
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'pi-support-chat' }), 'utf8');
  await fs.writeFile(path.join(dir, 'Dockerfile'), 'FROM node:22-alpine\nEXPOSE 8080\n', 'utf8');
  await fs.writeFile(path.join(dir, 'server.js'), `
    import express from 'express';
    import fs from 'node:fs';
    import path from 'node:path';
    const app = express();
    app.use(express.json());
    const DATA_FILE = path.join(process.cwd(), 'data', 'messages.json');
    function readMsgs() { try { return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); } catch { return []; } }
    function writeMsgs(list) { fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true }); fs.writeFileSync(DATA_FILE, JSON.stringify(list), 'utf8'); }
    app.get('/health', (_req, res) => res.json({ ok: true }));
    app.get('/api/messages', (_req, res) => res.json(readMsgs()));
    app.post('/api/chat', (req, res) => {
      const list = readMsgs();
      const row = { id: Date.now(), text: String(req.body?.message || '') };
      list.push(row);
      writeMsgs(list);
      res.status(201).json({ ok: true, message: row });
    });
    app.listen(process.env.PORT || 8080);
  `, 'utf8');
  await fs.writeFile(path.join(dir, 'public', 'i18n', 'vi.json'), JSON.stringify({
    title: 'Trợ lý Đơn hàng',
    send: 'Gửi tin nhắn',
    add9Pi: 'Thêm 9 ngôn ngữ Pi (dịch máy)',
  }), 'utf8');
  await fs.writeFile(path.join(dir, 'public', 'i18n', 'en.json'), JSON.stringify({
    title: 'Order Assistant',
    send: 'Send message',
    add9Pi: 'Add 9 Pi languages (machine-translated)',
  }), 'utf8');
  await fs.writeFile(path.join(dir, 'public', 'index.html'), `<!doctype html>
    <html lang="vi" dir="ltr">
      <head>
        <meta name="viewport" content="width=device-width,initial-scale=1">
        <style>
          body { font-family: system-ui, sans-serif; margin: 0; }
          main { max-width: 820px; margin: 0 auto; padding: 16px; display: grid; gap: 12px; }
          @media (max-width: 600px) { main { padding: 10px; } }
        </style>
      </head>
      <body>
        <header>
          <h1 data-i18n="title">Trợ lý Đơn hàng</h1>
          <select id="lang-select" aria-label="Language"><option value="vi">Tiếng Việt</option><option value="en">English</option></select>
          <button id="expand-pi-9" type="button" data-i18n="add9Pi">Thêm 9 ngôn ngữ Pi (dịch máy)</button>
        </header>
        <main class="card">
          <form id="chat-form">
            <label for="msg">Tin nhắn</label>
            <input id="msg" name="message" placeholder="Nhập câu hỏi..." />
            <button type="submit" data-i18n="send">Gửi tin nhắn</button>
          </form>
        </main>
        <script>
          const STORAGE_KEY = 'app_locale';
          function setLang(loc) { localStorage.setItem(STORAGE_KEY, loc); document.documentElement.lang = loc; document.documentElement.dir = loc === 'ar' ? 'rtl' : 'ltr'; }
          fetch('/api/messages').then((r) => r.json());
          document.getElementById('chat-form').addEventListener('submit', (e) => {
            e.preventDefault();
            fetch('/api/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ message: document.getElementById('msg').value }) });
          });
        </script>
      </body>
    </html>`, 'utf8');

  const okCheck = await evaluateProductDepth(dir, {
    name: 'Order Assistant',
    idea: 'Build a multilingual order assistant chat app',
  });
  assert.equal(okCheck.ok, true, okCheck.summary);
  assert.equal(okCheck.metrics.hasLanguageFoundation, true);

  // Verify empty translation keys are caught
  await fs.writeFile(path.join(dir, 'public', 'i18n', 'en.json'), JSON.stringify({
    title: 'Order Assistant',
    send: '',
  }), 'utf8');
  const badCheck = await evaluateProductDepth(dir, {
    name: 'Order Assistant',
    idea: 'Build a multilingual order assistant chat app',
  });
  assert.equal(badCheck.ok, false);
  assert.ok(badCheck.issues.includes('ui_empty_i18n_keys'));

  // Simulate per-message language matching handler across all 9 Pi languages
  function replyInMessageLanguage(msg) {
    const lang = detectMessageLanguage(msg) || 'English';
    const loc = localeFromLanguage(lang);
    return {
      locale: loc,
      language: lang,
      dir: isRtlLocale(loc) ? 'rtl' : 'ltr',
    };
  }
  for (const [loc, msg] of Object.entries(PI_9_CHAT_SAMPLES)) {
    const out = replyInMessageLanguage(msg);
    assert.equal(out.locale, loc);
    assert.equal(out.dir, loc === 'ar' ? 'rtl' : 'ltr');
  }
});
