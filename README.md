# App Builder — Pi SoloHost

A lean AI Builder for creating and testing SoloHost apps.

**Flow:** Idea → Build → Container Sandbox / Safe Preview → Playwright E2E → Publish to GitHub/GHCR → SoloHost install.

The Builder does not access the host Docker daemon and does not require a Docker socket. Preview runs inside the Builder runtime; GitHub Actions builds the final Docker image.

## Start (Quick Guide — Windows & Pi SoloHost)

- **Local Windows / Desktop:** Run `start-windows.ps1` (or `npm ci && npm start`). Open your **local Builder URL** (default `http://localhost:3000` or `http://localhost:18795` depending on `PORT`).
- **Pi SoloHost:** Start with Docker Compose (`docker compose up -d --build`) and open `http://HOST:18795/`.
  - **Note:** Your **Pi SoloHost login** and **local App Builder URL** are separate. You do **not** need a SoloHost cloud account just to run App Builder locally.
- **Create from a Blank Prompt:** Type a plain-language idea → review generated code changes & Diff → automatic static/runtime tests → safe Preview.
- **Undo & GitHub:** Use **↩ Undo / Versions** anytime to roll back safely. Pushing or renaming a remote **GitHub** repository always requires your explicit confirmation.
- **Resume Existing Project:** Select any saved app in the top dropdown. Saved checkpoints, Auto-Resume (`T+1m → T+3m → T+10m`), and local files stay intact across restarts.
- **Safe Rename:** Click **✎** next to the project selector to rename the **display name**. Your **local folder name** stays unchanged to protect source files, Git history, branches, and commits.

Run the Builder as a normal SoloHost app. Preview does not require Docker daemon access.


## Template Library (v1.8.32)

Open **Templates** in the header to browse the 146-entry catalog, search/filter by 15
categories, and describe an app idea for deterministic template matching. The catalog
distinguishes editable source, Docker package metadata, and reference-only entries.

Only a verified local source template can be copied into a new Builder project. Selecting
a source template queues the existing Improve workflow with the user's requested idea.
Docker package/reference entries remain recommendations until their real upstream image,
ports, environment variables, persistent storage, and SoloHost install manifest are verified.
See [TEMPLATE_LIBRARY.md](TEMPLATE_LIBRARY.md).
