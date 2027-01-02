import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  getConnectAiCopy,
  getWeakModelWarningCopy,
  getSimpleConnectStatus,
  translateAppError,
} from '../src/shared/everyday-copy.js';
import { buildStandardBrief } from '../src/panel/brief.js';
import { explainProjectInPlainLanguage } from '../src/quality/app-explainer.js';
import { evaluateDoneGate, shouldSwitchRepairStrategy, GATE_STATUS } from '../src/quality/done-gate.js';

test('P1.2 & P1.4: plain-language connect status, weak model risk warning, and unified error translator', () => {
  assert.equal(getSimpleConnectStatus('READY', {}, 'vi'), 'Sẵn sàng');
  assert.equal(getSimpleConnectStatus('INVALID_CREDENTIAL', {}, 'vi'), 'Sai khóa');
  assert.equal(getSimpleConnectStatus('RATE_LIMITED', { retryAt: '15:30' }, 'vi'), 'Hết lượt, thử lại lúc 15:30');
  assert.equal(getSimpleConnectStatus('READY', {}, 'id'), 'Siap');
  assert.equal(getSimpleConnectStatus('INVALID_CREDENTIAL', {}, 'en'), 'Invalid key');

  const weakVi = getWeakModelWarningCopy('vi', 'gemini-flash-lite');
  assert.match(weakVi.primaryCta, /Thêm model mạnh/i);
  assert.match(weakVi.secondaryCta, /Làm app đơn giản/i);

  const errAuth = translateAppError({ code: 'AI_AUTH', message: 'HTTP 401 bad key' }, 'vi');
  assert.match(errAuth.what, /khóa/i);
  assert.match(errAuth.dataSafe, /an toàn/i);
  assert.equal(errAuth.buttonLabel, 'Kiểm tra khóa AI');
  assert.equal(errAuth.raw, 'HTTP 401 bad key');

  const errCode = translateAppError({ code: 'RUNTIME', message: 'TypeError: x is undefined' }, 'vi');
  assert.equal(errCode.buttonLabel, 'Để AI sửa');
  assert.match(errCode.dataSafe, /gần nhất/i);

  assert.equal(getConnectAiCopy('vi').title, 'Kết nối AI để bắt đầu');
  assert.equal(getConnectAiCopy('id').title, 'Hubungkan AI untuk mulai');
  assert.equal(getConnectAiCopy('en').title, 'Connect AI to get started');
});

test('P1.3 & P2: buildStandardBrief structures domains cleanly without copying raw chat sentence as feature name', () => {
  const bobaVi = buildStandardBrief({ idea: 'Tôi muốn app bán trà sữa cho quán của tôi', language: 'vi' });
  assert.equal(bobaVi.domain, 'commerce-fnb');
  assert.ok(bobaVi.screens.includes('Thực đơn'));
  assert.ok(bobaVi.dataEntities.length >= 2);
  assert.ok(bobaVi.optionalQuestions.length <= 3);
  assert.ok(bobaVi.acceptanceCriteria.length >= 3);

  const expId = buildStandardBrief({ idea: 'Saya mau aplikasi catatan pengeluaran keluarga', language: 'id' });
  assert.equal(expId.targetUsers.length > 0, true);
  assert.equal(expId.optionalQuestions.length <= 3, true);

  const salonEn = buildStandardBrief({ idea: 'Haircut appointment booking app for my barber shop', language: 'en' });
  assert.equal(salonEn.domain, 'booking');
  assert.ok(salonEn.screens.some((s) => /booking/i.test(s)));
});

test('P2: explainProjectInPlainLanguage reads real project files and states honest storage & limits', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-explain-'));
  try {
    await fs.mkdir(path.join(dir, 'public'), { recursive: true });
    await fs.mkdir(path.join(dir, 'src'), { recursive: true });
    await fs.writeFile(
      path.join(dir, 'public/index.html'),
      '<html><head><title>Quán Trà Sữa Xanh</title></head><body><h1>Thực đơn</h1><button data-tab="orders">Đơn hàng</button><input id="search"></body></html>',
      'utf8',
    );
    await fs.writeFile(
      path.join(dir, 'src/server.js'),
      `import { DatabaseSync } from 'node:sqlite';
       app.get('/api/items', () => {});
       app.post('/api/items', () => {});
       app.put('/api/items/:id', () => {});
       app.delete('/api/items/:id', () => {});`,
      'utf8',
    );
    const out = await explainProjectInPlainLanguage(dir, { language: 'vi', projectName: 'Trà sữa' });
    assert.equal(out.appName, 'Quán Trà Sữa Xanh');
    assert.ok(out.features.some((f) => /Thêm mới/i.test(f)));
    assert.ok(out.features.some((f) => /Chỉnh sửa/i.test(f)));
    assert.ok(out.features.some((f) => /Xóa/i.test(f)));
    assert.match(out.storage, /SQLite/i);
    assert.ok(out.limits.some((l) => /đăng nhập/i.test(l)));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('P2: evaluateDoneGate NEVER reports PASS when checks are NOT_TESTED and enforces max 2 same-strategy repairs', () => {
  const unchecked = evaluateDoneGate({ serverStarted: true, consoleErrors: [], mobileUsable: true, language: 'vi' });
  assert.equal(unchecked.ok, false);
  assert.equal(unchecked.verdict, GATE_STATUS.NOT_TESTED);
  assert.equal(unchecked.label, 'Chưa kiểm');

  const passed = evaluateDoneGate({
    serverStarted: true,
    crud: { create: true, view: true, edit: true, delete: true, reloadPersists: true },
    consoleErrors: [],
    mobileUsable: true,
    briefCriteria: [{ label: 'Tạo đơn tính tiền đúng', status: 'PASS' }],
    language: 'vi',
  });
  assert.equal(passed.ok, true);
  assert.equal(passed.verdict, GATE_STATUS.PASS);
  assert.equal(passed.label, 'Xong');

  const failed = evaluateDoneGate({
    serverStarted: true,
    crud: { create: true, view: true, edit: false, delete: true, reloadPersists: true },
    consoleErrors: ['TypeError'],
    mobileUsable: true,
    language: 'en',
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.verdict, GATE_STATUS.FAIL);

  assert.equal(shouldSwitchRepairStrategy([{ strategy: 'patch_css' }], 'patch_css'), false);
  assert.equal(shouldSwitchRepairStrategy([{ strategy: 'patch_css' }, { strategy: 'patch_css' }], 'patch_css'), true);
});
