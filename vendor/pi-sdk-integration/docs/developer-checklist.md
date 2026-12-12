# Developer Checklist – Pi Integration Requirements

This checklist maps directly to the official Pi requirements that App Builder should expose as toggles / status indicators.

| # | Requirement | Module Status | Implementation Notes |
|---|-------------|---------------|----------------------|
| 1 | **Pi Authentication** – Users sign in with their Pi account | ✅ Ready | `PiConnector.authenticate()` |
| 2 | Server verifies every login via Pi `/me` endpoint | ✅ Ready | Backend `POST /api/pi/auth` → calls `GET /v2/me` |
| 3 | App Wallet created and receiving payments | ⚠️ User action | User must create App + Wallet in Developer Portal |
| 4 | **Pi Payments** – Users can pay with Pi inside the app | ✅ Ready | `PiConnector.createPayment()` |
| 5 | Full payment flow tested in Pi Sandbox with Test-Pi | ✅ Supported | Set `sandbox: true` in `Pi.init()` |
| 6 | Server approves and completes every payment via Platform API | ✅ Ready | Backend routes `/api/pi/payments/approve` + `/complete` |
| 7 | Interrupted payments are completed or cancelled on next login | ✅ Ready | `onIncompletePaymentFound` callback |
| 8 | Share button opens Pi native share dialog | ✅ Ready | `pi-share.js` helper |

---

## Recommended UI Toggles in App Builder

```
[x] Enable Pi Authentication
[x] Enable Pi Payments (U2A)
[ ] Use Sandbox (Test-Pi)          ← default ON for safety
[x] Auto-recover incomplete payments
[x] Show "Share with Pi" button
```

---

## Required Environment / Config

```env
PI_API_KEY=your_server_api_key_here
PI_SANDBOX=true                    # true = Testnet, false = Mainnet
PI_APP_CLIENT_ID=                  # optional, only if using pure OAuth Sign-in
```

---

## Official References

- Authentication: https://developers.minepi.com/docs/authenticate-user/Authentication
- Payments: https://developers.minepi.com/docs/accept-payment/Payments
- Platform API: https://developers.minepi.com/docs/api-reference/PlatformAPI
- Pi Sign-in (OAuth): https://github.com/pi-apps/pi-platform-docs/blob/master/pi-sign-in.md
