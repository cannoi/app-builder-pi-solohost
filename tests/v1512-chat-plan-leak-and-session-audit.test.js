import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  stripPlanJsonFromReply,
  summarizeCoordinatorChatReply,
  isClarifyingQuestionLine,
  isClarifyingQuestionsReply,
  sanitizeRootCauseHypothesis,
  extractCoordinatorPlanBundle,
} from '../src/panel/service.js';
import { PanelPlanner } from '../src/panel/planner.js';
import { buildProjectModel } from '../src/agent/project-model.js';

const FLASHCARD_USER_GOAL = 'Tạo ứng dụng thẻ ghi nhớ học tập có chế độ luyện tập và thống kê tiến độ';
const FLASHCARD_QUESTIONS_REPLY = [
  'Tôi đã hiểu ý tưởng của bạn về ứng dụng thẻ ghi nhớ học tập có chế độ luyện tập và thống kê tiến độ. Dưới đây là một số câu hỏi để tôi có thể hiểu rõ hơn về ứng dụng của bạn:',
  '',
  '1. Bạn muốn các thẻ ghi nhớ có những tính năng gì? Ví dụ: có thể thêm hình ảnh, âm thanh, hoặc chỉ cần văn bản đơn giản?',
  '2. Bạn muốn chế độ luyện tập như thế nào? Ví dụ: lựa chọn ngẫu nhiên, theo chủ đề, hoặc theo mức độ khó?',
  '3. Bạn muốn thống kê tiến độ như thế nào? Ví dụ: số lượng thẻ đã học, thời gian học, hoặc điểm số?',
  '',
  'Dựa trên những thông tin này, tôi sẽ đề xuất một tên ứng dụng và một tóm tắt sơ bộ về ứng dụng của bạn.',
].join('\n');

test('stripPlanJsonFromReply strips closed, unclosed, and truncated plan_json / JSON fences', () => {
  const closed = 'Tóm tắt 2 bước.\n<plan_json>{"steps":[{"title":"API"}]}</plan_json>';
  assert.equal(stripPlanJsonFromReply(closed), 'Tóm tắt 2 bước.');

  const unclosed = 'Tóm tắt kế hoạch.\n<plan_json>{"steps":[{"title":"Bị cắt giữa chừng"';
  assert.equal(stripPlanJsonFromReply(unclosed), 'Tóm tắt kế hoạch.');

  const truncatedFence = 'Kế hoạch ngắn.\n```json\n{"steps":[{"title":"Step 1"}],"coreDrafts":[{"path":"src/server.js"';
  assert.equal(stripPlanJsonFromReply(truncatedFence), 'Kế hoạch ngắn.');

  const withClarification = 'Cần xác nhận.\n<clarification>{"required":true,"question":"Chọn DB?"}</clarification>';
  assert.equal(stripPlanJsonFromReply(withClarification), 'Cần xác nhận.');
});

test('summarizeCoordinatorChatReply separates raw code blocks transparently without hiding prose or warnings', () => {
  const fake24kDump = [
    'Vâng, tôi đã hiểu rõ yêu cầu của bạn. Lỗi thực sự nằm ở src/server.js dòng 42 (missing await).',
    '### 3. Kế hoạch triển khai',
    '```sql\nCREATE TABLE snacks (id INTEGER PRIMARY KEY, name TEXT);\n```',
    '```javascript\n' + 'function openSnackModal() { return true; }\n'.repeat(550),
  ].join('\n\n');
  assert.ok(fake24kDump.length > 20000);

  const res = summarizeCoordinatorChatReply(fake24kDump, { language: 'Vietnamese' });

  assert.equal(res.condensed, true);
  assert.equal(res.codeDumpRemoved, true);
  assert.equal(res.rawCodeWarning, true);
  assert.equal(res.text.includes('```'), false);
  assert.equal(res.text.includes('openSnackModal'), false);
  assert.match(res.text, /⚠ AI trả về mã nguồn thô/);
  assert.match(res.text, /bị ngắt giữa chừng/);
  assert.match(res.text, /Lỗi thực sự nằm ở src\/server\.js dòng 42/);
  assert.match(res.text, /đã tách khối mã nguồn/);
});

test('summarizeCoordinatorChatReply does NOT truncate or hide long meaningful prose (>1600 chars) without code dumps', () => {
  const longDiagnostic = [
    'Báo cáo chẩn đoán chi tiết từ bằng chứng thực tế:',
    'Lỗi 500 tại POST /api/cards do thiếu bảng study_sessions trong src/db.js:88.',
    'Phân tích từng nguyên nhân gốc và giả thuyết chưa xác minh: '.repeat(45),
    'Kết thúc bằng lỗi thực tế: SQLITE_ERROR: no such table: study_sessions.',
  ].join('\n\n');
  assert.ok(longDiagnostic.length > 2500);

  const res = summarizeCoordinatorChatReply(longDiagnostic, { language: 'Vietnamese' });
  assert.equal(res.condensed, false);
  assert.equal(res.codeDumpRemoved, false);
  assert.equal(res.rawCodeWarning, false);
  assert.equal(res.truncated, false);
  assert.equal(res.text, longDiagnostic);
  assert.match(res.text, /SQLITE_ERROR: no such table: study_sessions/);
});

test('summarizeCoordinatorChatReply respects user language (Turkish & English) when separating raw code blocks', () => {
  const trDump = 'Hata src/server.js içinde bulundu.\n```js\nconst a = 1;\nconst b = 2;\n```';
  const trRes = summarizeCoordinatorChatReply(trDump, { language: 'Turkish' });
  assert.equal(trRes.codeDumpRemoved, true);
  assert.equal(trRes.rawCodeWarning, true);
  assert.match(trRes.text, /kod bloğu ayrıldı/);
  assert.match(trRes.text, /Hata src\/server\.js içinde bulundu/);
  assert.equal(trRes.text.includes('```'), false);

  const enDump = 'Root cause confirmed in src/db.js:12.\n```sql\nSELECT * FROM orders;\n```';
  const enRes = summarizeCoordinatorChatReply(enDump, { language: 'English' });
  assert.equal(enRes.codeDumpRemoved, true);
  assert.equal(enRes.rawCodeWarning, true);
  assert.match(enRes.text, /code block separated/);
  assert.match(enRes.text, /Root cause confirmed in src\/db\.js:12/);
  assert.equal(enRes.text.includes('```'), false);

  const concise = 'Tôi đã kiểm tra src/server.js và sẽ thêm 3 đồ uống mẫu có ảnh SVG rồi chạy QA.';
  const kept = summarizeCoordinatorChatReply(concise, { language: 'Vietnamese' });
  assert.equal(kept.condensed, false);
  assert.equal(kept.text, concise);
});

test('clarifying questions (flashcard session) are NEVER converted into build tasks or rootCauseHypothesis', () => {
  assert.equal(isClarifyingQuestionLine('Bạn muốn các thẻ ghi nhớ có những tính năng gì?'), true);
  assert.equal(isClarifyingQuestionLine('Do you want audio support?'), true);
  assert.equal(isClarifyingQuestionLine('Thêm bảng flashcards và API CRUD vào src/db.js'), false);

  assert.equal(isClarifyingQuestionsReply(FLASHCARD_QUESTIONS_REPLY), true);
  assert.equal(sanitizeRootCauseHypothesis(FLASHCARD_QUESTIONS_REPLY), '');
  assert.match(
    sanitizeRootCauseHypothesis('Root cause: missing foreign key in src/db.js line 41.'),
    /missing foreign key/,
  );

  const bundle = extractCoordinatorPlanBundle({
    replyText: FLASHCARD_QUESTIONS_REPLY,
    goal: FLASHCARD_USER_GOAL,
    language: 'Vietnamese',
    templateChoice: { templateId: 'domain-education', useMinimalShell: false },
    templateBlueprint: { knownFiles: ['package.json', 'src/server.js', 'src/db.js', 'public/app.js'] },
    isNewAppWorkspace: true,
  });

  assert.equal(bundle.hadOnlyQuestions, true);
  assert.equal(bundle.ignoredQuestions.length, 3);
  const codingTasks = bundle.tasks.filter((t) => t.kind !== 'verify');
  assert.equal(codingTasks.length, 1);
  assert.doesNotMatch(codingTasks[0].title, /\?/);
  assert.doesNotMatch(codingTasks[0].title, /Bạn muốn/);
  assert.match(codingTasks[0].title, /Build "/);

  // Also ensure stray question inside <plan_json> is filtered out
  const structuredWithQuestion = `<plan_json>{"steps":[{"title":"Bạn muốn giao diện màu gì?"},{"title":"Xây dựng bảng flashcards trong src/db.js"}]}</plan_json>`;
  const mixed = extractCoordinatorPlanBundle({
    replyText: structuredWithQuestion,
    goal: FLASHCARD_USER_GOAL,
    language: 'Vietnamese',
    isNewAppWorkspace: true,
  });
  assert.equal(mixed.hadOnlyQuestions, false);
  assert.equal(mixed.ignoredQuestions.length, 1);
  assert.deepEqual(
    mixed.tasks.filter((t) => t.kind !== 'verify').map((t) => t.title),
    ['Xây dựng bảng flashcards trong src/db.js'],
  );
});

test('reviewCoordinatorPlan skips redundant AI critic call when skipAiCritic is true', async () => {
  let criticCalls = 0;
  const planner = new PanelPlanner({
    aiComplete: async () => {
      criticCalls += 1;
      return { json: { ok: true, issues: [] } };
    },
  });

  const res = await planner.reviewCoordinatorPlan({
    title: FLASHCARD_USER_GOAL,
    tasks: [{
      id: 't1',
      title: `Build "${FLASHCARD_USER_GOAL.slice(0, 60)}"`,
      goal: FLASHCARD_USER_GOAL,
      kind: 'code',
      targets: [{ path: 'src/server.js' }],
      dependsOn: [],
      acceptance: ['App starts cleanly and critical flows work without console/API errors'],
      risk: 'low',
    }],
    knownFiles: ['package.json', 'src/server.js', 'public/index.html', 'public/app.js'],
    language: 'Vietnamese',
    skipAiCritic: true,
  });

  assert.equal(res.ok, true);
  assert.equal(criticCalls, 0);
  assert.ok(res.tasks.some((t) => t.kind === 'verify'));
});

test('buildProjectModel ignores JS imports ("node") and English comments ("the") as SQL tables', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-sql-clean-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'sql-clean', type: 'module' }));
  await fs.writeFile(
    path.join(root, 'src-db.js'),
    [
      "import { DatabaseSync } from 'node:sqlite';",
      '// Update the record from the disk before returning',
      '/* Delete from cache or join the queue */',
      "export function init(db) { db.exec('CREATE TABLE IF NOT EXISTS app_records (id INTEGER PRIMARY KEY)'); }",
      "export function list(db) { return db.prepare('SELECT id FROM app_records').all(); }",
    ].join('\n'),
  );

  const model = await buildProjectModel(root);
  const names = (model.knowledge?.dbTables || []).map((x) => x.name);
  assert.ok(names.includes('app_records'), 'real SQL table must be preserved');
  assert.equal(names.includes('node'), false, 'must not treat node:sqlite import as SQL table');
  assert.equal(names.includes('the'), false, 'must not treat comment word "the" as SQL table');
  assert.equal(names.includes('cache'), false, 'must not treat block comment word "cache" as SQL table');
});
