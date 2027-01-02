# App Builder — Pi SoloHost (v1.58.3)

## 1. Start the Builder

### Option A — Pi SoloHost (Docker Compose)
```bash
docker compose up -d --build
```
Open `http://HOST:18795/`.

### Option B — Local Windows / Desktop
Run `start-windows.ps1` (or `npm ci && npm start`) and open your local Builder URL (e.g. `http://localhost:3000` or `http://localhost:18795`).

> **Important:** Your **SoloHost admin login** and your **local App Builder URL** are separate. You do not need to log in to SoloHost to build and test apps locally.

Safe preview testing is built in. No Docker socket, privileged mode, or manual engine configuration is required.

Configure any supported AI provider key (OpenRouter, Gemini, DeepSeek, etc.) inside **Settings → AI Providers**. Keys are stored locally in the encrypted vault and never overwritten or deleted automatically on error.

## 2. Build, test, inspect Diff & Undo

```text
Blank Prompt → Understand → Plan → Code & Diff → Tests → Safe Preview → Undo / Resume
```

- Every code-changing task runs in a sandbox checkpoint and supports **↩ Undo / Versions**.
- Temporary AI pauses (429 / 5xx / network / timeout) schedule automatic recovery on the **T+1m → T+3m → T+10m** ladder with **Resume Now / Pause / Undo / Cancel Recovery** controls.
- Open any saved app from the top selector to **Resume** where you left off.
- Rename the **display name** safely via **✎**; the local folder name is preserved to protect source files, Git history, branches, and commits.

## 3. Publish (explicit confirmation)

Use **Publish** in App Builder only when you explicitly confirm pushing to GitHub. GitHub Actions builds and publishes the final GHCR image. Do not install a SoloHost package until the exact GHCR image tag is confirmed.
