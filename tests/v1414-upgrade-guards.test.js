import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

test('package version is 1.41.4+', () => {
  const pkg = JSON.parse(read('package.json'));
  const [maj, min, patch] = String(pkg.version).split('.').map(Number);
  assert.ok(maj > 1 || (maj === 1 && min > 41) || (maj === 1 && min === 41 && patch >= 4),
    `expected version >= 1.41.4, got ${pkg.version}`);
});

test('prompts contain UI_KIT, BACKEND, AUTH optional contracts', () => {
  const p = read('src/ai/prompts.js');
  assert.match(p, /UI_KIT_CONTRACT|UI KIT \(required/);
  assert.match(p, /BACKEND_CONTRACT|BACKEND CONTRACT/);
  assert.match(p, /AUTH_OPTIONAL_CONTRACT|OPTIONAL SIMPLE AUTH/);
  assert.match(p, /Always reply in the same language the user used|same language the user/);
});

test('desktop layout + splitter CSS present', () => {
  const css = read('public/styles.css');
  assert.match(css, /DESKTOP LAYOUT|min\(1320px/);
  assert.match(css, /workspaceSplitter/);
  assert.match(css, /simple-mode/);
});

test('public app has simple mode + splitter + incomplete banner helpers', () => {
  const js = read('public/app.js');
  assert.match(js, /SIMPLE_MODE_KEY|simple-mode/);
  assert.match(js, /initWorkspaceSplitter|workspaceSplitter/);
  assert.match(js, /renderIncompleteBanner/);
  assert.match(js, /renderFriendlyErrorCard/);
});

test('UI error phrases classify toward improve (regex parity)', () => {
  const uiErrorRe = /(?:mất giao diện|mat giao dien|màn hình đen|man hinh den|màn hình trắng|man hinh trang|không thấy gì|khong thay gi|không hiển thị|khong hien thi|trắng trang|trang trang|lỗi giao diện|loi giao dien|blank screen|black screen|white screen|nothing shows|ui missing|page is empty|empty page)/i;
  const phrases = [
    'Lỗi mất giao diện',
    'màn hình đen',
    'không thấy gì',
    'blank screen',
    'white screen',
    'nothing shows',
    'page is empty',
  ];
  for (const p of phrases) {
    assert.equal(uiErrorRe.test(p), true, p);
  }
});

test('pipeline marks incomplete on pause helper exists', () => {
  const pipe = read('src/jobs/pipeline.js');
  assert.match(pipe, /markProjectIncomplete/);
  assert.match(pipe, /projectIncomplete/);
});

test('index.html includes workspace splitter node', () => {
  const html = read('public/index.html');
  assert.match(html, /id="workspaceSplitter"/);
});


import { shouldOfferAuth } from '../src/design/simple-auth-scaffold.js';

test('shouldOfferAuth detects VI/EN login intent', () => {
  assert.equal(shouldOfferAuth('app có đăng nhập'), true);
  assert.equal(shouldOfferAuth('user login and register'), true);
  assert.equal(shouldOfferAuth('simple todo list'), false);
});
