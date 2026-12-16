# Architecture Overview

## High-level Flow

```
┌─────────────────────┐         ┌──────────────────────┐         ┌─────────────────┐
│  Frontend (Browser) │         │  Backend (SoloHost)  │         │  Pi Platform    │
│  PiConnector        │         │  pi-routes.js        │         │  api.minepi.com │
└─────────┬───────────┘         └──────────┬───────────┘         └────────┬────────┘
          │                                │                              │
          │ 1. Pi.authenticate()           │                              │
          │───────────────────────────────►│                              │
          │                                │ 2. GET /v2/me (Bearer token) │
          │                                │─────────────────────────────►│
          │                                │◄─────────────────────────────│
          │ 3. Session / JWT               │                              │
          │◄───────────────────────────────│                              │
          │                                │                              │
          │ 4. Pi.createPayment()          │                              │
          │───────────────────────────────►│                              │
          │   onReadyForServerApproval     │ 5. POST /payments/{id}/approve
          │                                │─────────────────────────────►│
          │                                │                              │
          │ 6. User signs tx in Pi Wallet  │                              │
          │                                │                              │
          │ 7. onReadyForServerCompletion  │ 8. POST /payments/{id}/complete
          │───────────────────────────────►│─────────────────────────────►│
          │                                │                              │
          │ 9. Unlock feature / deliver    │                              │
          │◄───────────────────────────────│                              │
```

## Key Design Decisions

1. **API Key ownership**  
   The Server API Key belongs to the end-user’s App. It is stored only inside their SoloHost instance (environment variable or encrypted config). App Builder never stores or proxies the key permanently.

2. **Backend runs next to the app**  
   The approve/complete logic runs inside the same SoloHost container (or the user’s own backend). This keeps the key local and removes any middleman.

3. **Frontend is a thin wrapper**  
   `PiConnector` hides all Pi SDK complexity. App Builder only needs to call 3–4 methods.

4. **Sandbox by default**  
   New apps start in sandbox mode. Switching to Mainnet is an explicit user action (change key + flag).

5. **Incomplete payment recovery**  
   Always pass `onIncompletePaymentFound` to `authenticate`. The backend will attempt to complete or cancel the payment.

## Security Rules (enforced in code)

- Server API Key is never sent to the browser.
- Access tokens are verified on every login via `/me`.
- Features are unlocked **only** after a successful `/complete` response.
- State parameter is checked on OAuth callbacks (if pure OAuth is used).
