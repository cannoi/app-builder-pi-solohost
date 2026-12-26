# Prompt ke hoach nang cap toi uu App Builder for Pi SoloHost

Ban la kien truc su he thong. Muc tieu: App Builder quoc te, da ngon ngu, chat theo ngon ngu nguoi dung, AI huu ich cho nguoi pho thong.

## Hien trang da co (v1.51.x / Phuong an C)
- PANEL_PLANNING / PROPOSAL / BRIEF / EVALUATION: preferredTier strong
- MAX_INSPECT_FILES=1200, tool calls=12, snapshot 24k
- Implementation Blueprint v2, handoffPacket, hash-safe drafts
- NOT_VERIFIED khong PASS gia
- web_search / web_read trong Panel tools (SSRF-safe)
- v1.51.1: mo rong model manh khi user chi luu flash-lite; snapshot template 16 file; start-windows.ps1 ASCII an toan

## Van de thuc te can giai
1) User chi cau hinh gemini-*-flash-lite -> ke hoach/tao app yeu, thieu ma nguon template
2) Survey template dung limit thap trong 1 lan tool call -> AI chi "doc 1 nguon"
3) Ke hoach co blueprint nhung draft code chua luon duoc tai su dung sau Duyet
4) Local Intent / Ollama tren Windows thieu binary -> fallback rule
5) Settings i18n key tho (da fix o ban truoc; giu parity locale)

## Ke hoach nang cap (uu tien)
P0. Model routing
- Khi enforceStrong va connection chi co Tier C: auto-try Flash/Pro cung provider key (da bat dau o 1.51.1)
- UI canh bao ro: "Ban dang dung model nhe; them Flash/Pro de ke hoach tot hon"
- Khong silent PASS neu model yeu bi ep dung

P1. Template-grounded create
- list_template_files default >= 400; snapshot >= 12-16 file cot loi (1.51.1)
- Bat buoc read cac file: package.json, server entry, public/index.html, routes
- Blueprint phai liet ke path + ham/dong + tieu chi nghiem thu

P2. Approve handoff
- Duyet Ke hoach: giu Mission, TaskContractV3, handoffPacket, evidencePack, UPTC
- Unified Agent ghi file duy nhat sau hash check; khong goi AI phan tich lai tu dau

P3. Verification
- evaluator + verification-orchestrator: NOT_VERIFIED != PASS
- lang_switch / interaction can DOM change that

P4. Windows / Local Intent
- start-windows.ps1 ASCII, tu tim Ollama, khong crash encoding
- Local Intent default ON, Settings tat duoc

P5. UX pho thong
- 14 locale; chat reply dung ngon ngu user
- Giu gemini/deepseek hub; khong de local AI duyet/huy/ghi

## Tieu chi xong
- Tao app tu template: log thay model tier A/S khi key Gemini co kha nang
- Snapshot template >= 10 file paths trong plan context
- Approve -> file changes match blueprint paths
- start-windows.ps1 chay tren Windows PowerShell 5.1 khong loi cu phap
