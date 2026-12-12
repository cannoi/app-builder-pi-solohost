# Pi SDK Integration Module for App Builder (SoloHost)

**Version:** 1.1.0  
**Target:** App Builder for Pi SoloHost  
**Goal:** Complete, production-ready Pi Authentication + Payments module with minimal user configuration.

---

## Core Principles

1. **No intermediary** – Each app uses its own Server API Key and App Wallet. Money goes directly to the app creator.
2. **User data stays with user** – API Key is stored only in the user’s SoloHost instance.
3. **Minimal configuration** – End-user only pastes their Server API Key once.
4. **Stable + Secure** – Follows official Pi flow (authenticate → /me → createPayment → approve → complete).
5. **Sandbox-first** – Defaults to Testnet / Test-Pi.
6. **Multi-language ready** – User-facing guides are provided in English and Vietnamese. App Builder should detect the user’s language and show the matching guide.

---

## Language Handling (Important for App Builder)

When the user opens the Pi Integration setup screen:

- Detect the user’s preferred language (from browser, system, or App Builder setting).
- If language is Vietnamese → show `docs/user-setup-guide-vi.md`
- Otherwise → show `docs/user-setup-guide.md` (English)
- You may also load the content into the UI as step-by-step instructions instead of raw markdown.

---

## What this package provides

| Feature                              | Status | Notes                                      |
|--------------------------------------|--------|--------------------------------------------|
| Pi Authentication                    | ✅     | `Pi.authenticate` + server `/me` verify    |
| Pi Payments (U2A)                    | ✅     | Full approve + complete handshake          |
| Incomplete payment recovery          | ✅     | Handled on next login                      |
| Share button                         | ✅     | Opens Pi / Web share dialog                |
| Sandbox support                      | ✅     | `sandbox: true` by default                 |
| Backend proxy (approve/complete)     | ✅     | Express-style routes ready                 |
| Frontend wrapper                     | ✅     | Single class `PiConnector`                 |
| User guide (EN + VI)                 | ✅     | Includes “Create new App” step             |
| Checklist matching Pi requirements   | ✅     | Ready for App Builder UI toggles           |

---

## Quick Start for App Builder / AI Agents

1. Copy the entire `pi-sdk-integration` folder into your project.
2. Use `frontend/pi-connector.js` as the client entry point.
3. Mount backend routes from `backend/pi-routes.js`.
4. In the setup UI, show the appropriate language guide (`user-setup-guide.md` or `user-setup-guide-vi.md`).
5. Let the user paste their **Server API Key** (one-time).
6. Store the key securely in the user’s environment (never in frontend).

---

## Directory Structure

```
pi-sdk-integration/
├── README.md
├── docs/
│   ├── user-setup-guide.md            ← English (optimized)
│   ├── user-setup-guide-vi.md         ← Vietnamese
│   ├── developer-checklist.md
│   └── architecture.md
├── frontend/
│   ├── pi-connector.js
│   └── pi-share.js
├── backend/
│   ├── pi-routes.js
│   └── pi-service.js
├── config/
│   └── example.env
└── examples/
    └── minimal-usage.html
```

---

## End-user flow (summary)

1. Open Pi Browser → Develop
2. Create new App (if needed) on **Testnet**
3. App Configuration → **API Key** → copy key
4. App Configuration → **App Wallets** → create wallet
5. (Recommended) Enable **Pi Sign-In**
6. Paste API Key into App Builder → Save

---

## Security Notes

- Never expose the Server API Key to the browser.
- Always verify accessToken via `/me` on the server.
- Unlock features **only after** successful `/complete`.
- Store the API Key encrypted or in environment variables inside the user’s SoloHost instance.

---

## Official References

- https://developers.minepi.com/docs
- Authentication, Payments, Platform API documentation
