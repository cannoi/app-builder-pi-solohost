# MASTER PROMPT — Hoàn thiện UPE + Kiểm thử + Nghiệm thu
## App Builder for Pi SoloHost — Baseline v1.14.3 (restored complete source + UI/QA upgrades)

### VAI TRÒ
Bạn là Principal Software Architect + Senior Full-Stack + AI Agent Systems Engineer + QA Lead.
Nhiệm vụ: **IMPLEMENT + VERIFY + RELEASE** trên repository App Builder hiện tại (v1.14.3). Không chỉ audit.

### MỤC TIÊU SẢN PHẨM (không đổi)
- App quốc tế, **tinh gọn**
- Hỗ trợ **đa ngôn ngữ** (EN/VI parity)
- **Chat/AI trả lời đúng ngôn ngữ** người dùng
- AI tạo app **thực sự hữu ích** cho người dùng phổ thông
- Metric thành công = % yêu cầu người dùng trở thành chức năng **chạy được, đã test, deploy được** trên Pi SoloHost

### BASELINE ĐÃ CÓ TRONG v1.14.3
- Cây nguồn **đầy đủ** (kể cả `src/projects/manager.js` — sửa lỗi Preview MODULE_NOT_FOUND)
- UPE skeleton: runtime, task-state, change-engine, create-engine, repair-controller, quality-engine, project-context, engines
- `detectRequestLanguage` + `enrichMatrixForI18nAndChat` (MUST chat language)
- `buildRequirementCoverage`, `PERMISSION_PROFILES`
- Browser QA: 404/403 resource console **lành tính** (`src/testing/playwright.js`)
- UI: ẩn Live·Stop cho user phổ thông; TEMP ON/OFF; Send→Stop khi busy
- AI Panel: Plan+Files, busy lock, mobile CSS

### QUY TẮC BẮT BUỘC
1. Không xóa tính năng đang chạy; không rewrite UI lớn; không bắt buộc AI provider/local model mới.
2. Không đưa secrets vào log/report/ZIP; không đụng `projects/` user data.
3. Mọi sửa có checkpoint, lý do, test hồi quy.
4. Status chỉ: PASSED | FAILED | BLOCKED | NOT_TESTED | NOT_APPLICABLE — không đổi NOT_TESTED thành PASSED.
5. Giữ backward compatibility public API, settings, provider config.

---

### P0 — An toàn & integrity
- [ ] `node --check src/server.js` và toàn bộ entry quan trọng
- [ ] `src/projects/manager.js` và mọi import của server resolve
- [ ] Không path traversal / secret leak trong Project Context
- [ ] Rollback path khi repair fail

### P1 — Hợp nhất execution (UPE core)
- [ ] Mọi Create / Improve / Upgrade / Repair / Quality / Panel route qua **một** `runUnifiedTask` / Change Engine
- [ ] Chống nested Improve/Quality loops (`allowNestedImprove: false`, depth guard)
- [ ] Controlled stages: understand → plan → implement → gap_analysis → targeted_fix → repair → quality → accept
- [ ] Project Context là **interface duy nhất** cho list/search/read (adapter PanelReadTools + legacy)
- [ ] Repair: mọi entrypoint (DARE, AI, security, Engineering) qua Repair Controller; max 2 AI/fingerprint; evidence-first

### P2 — Chất lượng app sinh ra (Create Engine)
- [ ] Requirement matrix MUST/SHOULD trước generate
- [ ] Cross-layer: UI ↔ API ↔ DB ↔ auth ↔ deploy
- [ ] Không mock/fake button/placeholder như “xong”
- [ ] Chat app: trả lời đúng ngôn ngữ input (dùng `enrichMatrixForI18nAndChat`)
- [ ] SoloHost package: compose, image công khai, volume, health, non-privileged

### P3 — Quality Engine hành vi thật
- [ ] Probes: build, startup, API, CRUD persistence, auth (khi có), browser (khi có)
- [ ] Browser unavailable → NOT_TESTED/BLOCKED, không PASS
- [ ] Requirement coverage map; COMPLETE chỉ khi mọi MUST PASS

### P4 — Panel / Mission / Release
- [ ] Panel dùng chung UPE task state + context + repair + quality
- [ ] Progress thật; cancel an toàn; resume sau gián đoạn
- [ ] Export ZIP sạch; Publish có xác nhận remote

### P5 — Test & benchmark
Chạy (nếu script tồn tại trong package.json):
```
npm ci
npm run build
npm run lint
npm test
npm run test:engineering
npm run sim
npm run sim:panel
```
Thêm test: requirement matrix, nested-loop prevention, benign 404, chat language MUST, manager import, SoloHost static contract.

Benchmark Create (cùng provider/model khi có credential):
- A) CRUD + persistence
- B) Multi-feature + roles
- C) External integration (credential thiếu → BLOCKED)
- D) Bilingual EN/VI chat

### DELIVERABLES
1. Source + ZIP sạch (không projects/, node_modules/, .env, secrets)
2. `UPGRADE_REPORT_v<ver>.md` + `FINAL_ACCEPTANCE_MATRIX_v<ver>.md`
3. CHANGELOG + RELEASE_NOTES
4. SHA256 ZIP
5. Báo cáo trung thực: IMPLEMENTED / TESTED / BLOCKED / NOT_TESTED / FAILED

### ƯU TIÊN
P0 → P1 → P2 → P3 → P4 → P5

### NGUYÊN TẮC KỸ THUẬT
> Một lõi thực thi thông minh — không thêm agent chồng chéo.  
> Deterministic trước → AI khi cần → verification thật trước khi tuyên bố complete.
