# v1.59.1 Continuation Report

## ĐÃ LÀM (bổ sung sau 1.59.0)
1. **TaskOutcome gắn vào task-sandbox** (partial promote + discard) → `result.taskOutcome`.
2. **start_preview** tool: catalog + INTEL_TOOL_NAMES + CREATE/EDIT profiles + dispatch `runStartPreview`.
3. **AI simulation** (deterministic, 0 token API): 7 tests chứng minh
   - CREATE có start_preview/preview_request
   - Finish không verify → không product accepted
   - Gallery upload/reject/list → complete+accepted
   - NO_RESPONSE có cấu trúc
4. **14/14** unit+simulation PASS

## CHƯA LÀM / NOT_TESTED
- P0 benchmark 10 lỗi + bộ ẩn với AI thật
- P2 messages[] history chuẩn provider
- P3 UI hiển thị taskOutcome end-to-end
- P4 contract test gallery trên app chạy thật
- P5 gỡ heuristic sau benchmark
- Windows E2E / full npm test

## Files
- src/projects/task-sandbox.js
- src/agent/tool-schemas.js, tool-catalog.js, tools/project-intel-tools.js
- src/agent/task-outcome.js
- tests/v159-standardization.test.js, tests/v159-ai-simulation.test.js
- package.json 1.59.1
