# Báo cáo nâng cấp App Builder for Pi SoloHost — v1.42.8

## 1. Phân tích nguyên nhân gốc rễ từ dữ liệu lỗi thực tế (`data/factory.db`)
Kiểm tra trực tiếp các job `create_app` gần nhất (`bb5da132`, `d172792a`, `33cea9e5`, `5db7eb67`) cho thấy toàn bộ 4 app đều chết tại `stage: "template"` với thông báo:
`across consec…⚠ Template creation failed: userLanguage is not defined. Template mode is ON; no demo/AI-only fallback was used.✓ Job finished.`

Nguyên nhân chính xác gồm 4 điểm:
1. **`ReferenceError: userLanguage is not defined` trong `src/jobs/pipeline.js` (`executeCreateBuildStageInWorkspace`)**:
   - Biến `userLanguage` chỉ được khai báo trong scope handler `create_app` (dòng 752), không tồn tại trong hàm tách riêng `executeCreateBuildStageInWorkspace` (dòng 919).
   - Ở dòng 1065 (`mandatoryFreshProductRulesBlock({ ..., language: userLanguage })`), lỗi `ReferenceError` ném ra và bị block `catch {}` trống ở dòng 1113 nuốt mất, làm pass tùy biến UI bị hủy hoàn toàn.
   - Ở dòng 1181 (`evaluateDomainAcceptance(..., { ..., language: userLanguage || '' })`), lỗi `ReferenceError` lại nổ tiếp và rơi vào `catch (err)` ở dòng 1323 (`Template creation failed: userLanguage is not defined...`).
2. **Vòng khởi tạo chất lượng báo sai `"template was not customized ... across consecutive attempts"` (`src/templates/init-loop.js`)**:
   - `improveProject()` trả về chuẩn `OUTCOMES` (`DONE` / `PARTIAL` / `ACTION_LOOP`), nhưng `runInitQualityLoop` ở dòng 121 chỉ công nhận chuỗi `'APPLIED'`, khiến mọi lần Agent viết xong file vẫn bị coi là chưa tùy biến và quay lặp 3 vòng vô ích.
3. **Báo sai `✓ Job finished.` dù job thất bại (`src/jobs/queue.js`)**:
   - Khi pipeline trả về `{ failed: true, code: ... }`, `JobQueue.kick()` vẫn gọi `this.finish()` và phát sự kiện `'Job finished.'` thay vì đánh dấu job `failed`.
4. **Lỗ hổng kiểm tra AST toàn dự án (`tests/no-undeclared-identifiers.test.js` & `src/jobs/pipeline.js:2590`)**:
   - Quét AST toàn bộ `src/` phát hiện thêm lỗi tiềm ẩn `r.json` chưa khai báo trong `repairGithubActionsFailure` (`src/jobs/pipeline.js:2590-2591`) và `activity` trong `src/api/routes.js:165`.

## 2. ĐÃ LÀM (v1.42.8)
- **`src/jobs/pipeline.js`**:
  - Truyền và định nghĩa chuẩn `userLanguage` ngay đầu `executeCreateBuildStageInWorkspace` từ `explicitUserLanguage` / `langOpts` / ngôn ngữ của ý tưởng (`create_app` và `continue_build`).
  - Không còn nuốt `ReferenceError` / `SyntaxError` trong pass tùy biến tập trung, đồng thời ghi log rõ ràng khi có lỗi khác.
  - Sửa lỗi biến `r` chưa khai báo tại `repairGithubActionsFailure` (thay bằng `repairRes`).
- **`src/templates/init-loop.js`**:
  - Công nhận đúng các kết quả thành công (`APPLIED`, `DONE`, `PARTIAL`, `SUCCESS`, và kết quả `ok` từ `runActionLoop`) khi có file app ngoài `solohost/` được chỉnh sửa; đánh dấu `.builder-template.json` và dừng ngay sau 1 vòng đạt chuẩn thay vì lặp 3 vòng báo giả.
- **`src/jobs/queue.js`**:
  - Khi handler trả về `{ failed: true }`, lưu `status = 'failed'`, `stage = 'failed'`, giữ nguyên `result` chi tiết cho UI và không còn phát sai `'Job finished.'`.
- **`src/api/routes.js` & `tests/no-undeclared-identifiers.test.js` (`npm run lint`)**:
  - Sửa `activity` tại `/api/activity/unified` sang `app?.activity?.list`.
  - Nâng cấp `npm run lint` quét AST (`findUndefinedIdentifiers`) trên **toàn bộ file `.js`/`.mjs` trong `src/`** để chặn triệt để lỗi biến chưa khai báo trong tương lai.
- **Kiểm thử & Đóng gói**:
  - Thêm bộ test `tests/v1428-template-userlanguage-and-undef.test.js`.
  - Cập nhật phiên bản `1.42.8` tại `package.json`, `public/index.html` và đóng gói qua `scripts/release-pack.py`.

## 3. KHÔNG ĐỘNG VÀO / GIỮ NGUYÊN
- Giữ nguyên toàn bộ `solohost/`, `src/i18n/`, dữ liệu người dùng tại `data/` và `projects/`, cơ chế khóa model `v1.42.5`, tìm/chọn/sửa model `v1.42.6`, và chống trùng app + công cụ sandbox `v1.42.7`.
- Các file sửa ngoài `pipeline.js` (`src/templates/init-loop.js`, `src/jobs/queue.js`, `src/api/routes.js`, `tests/no-undeclared-identifiers.test.js`) đều cần thiết để giải quyết triệt để lỗi báo sai "across consecutive attempts", sự kiện giả "✓ Job finished." và chốt chặn AST toàn dự án.
