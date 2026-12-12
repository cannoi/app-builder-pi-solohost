# Pi Login & Payments – Quick Setup Guide
**(Do this only once)**

This guide helps you connect your app to Pi Network so users can sign in and pay with Pi.

---

### Step 1: Open the Developer Portal

1. Open **Pi Browser** on your phone.
2. Tap the menu → select **Develop**.

---

### Step 2: Create a new App (if you don’t have one yet)

If you already have an app, skip to Step 3.

1. Tap **New App**.
2. Enter your app name (example: the same name you use in App Builder).
3. Choose **Testnet** (recommended for first-time setup – safe testing with Test-Pi).
4. Complete the basic information and create the app.

You will now see your App dashboard with the yellow **Testnet** badge.

---

### Step 3: Get your Server API Key

1. On the App dashboard, tap **App Configuration**.
2. Select **API Key**.
3. Generate or reveal the **Server API Key**.
4. **Copy** the entire key (treat it like a password – keep it secret).

---

### Step 4: Create the App Wallet (required)

1. Still inside **App Configuration**.
2. Select **App Wallets**.
3. Create a wallet for your App if you don’t have one.
4. This wallet will receive all payments from your users.

> Without an App Wallet, payments cannot be received.

---

### Step 5: Enable Pi Sign-In (recommended)

1. Go back to the main App screen.
2. Tap **Pi Sign-In** (it may show “Not Set Up”).
3. Follow the on-screen instructions to enable it.
4. If asked for a Redirect URI, you can use `http://localhost` while testing.

---

### Step 6: Paste the Key into App Builder

1. Open **App Builder for Pi SoloHost** on your computer.
2. Go to **Pi Settings** / **Pi Integration**.
3. Paste the **Server API Key** you copied earlier.
4. Click **Save**.

---

### Done!

Your app can now:
- Let users **Sign in with Pi**
- Accept **Pi payments**
- Receive money directly into **your App Wallet** (no middleman)

---

### Important Notes

| Item              | Recommendation                                      |
|-------------------|-----------------------------------------------------|
| Network           | Start with **Testnet** (yellow badge)               |
| API Key           | Never put it in frontend code                       |
| App Wallet        | Must be created                                     |
| Mainnet           | Create a new App on Mainnet when ready for real Pi  |

---

### Troubleshooting

- Make sure you copied the **full** API Key.
- Check that your App is on **Testnet** or **Mainnet** matching the setting in App Builder.
- Confirm an **App Wallet** exists under App Configuration → App Wallets.

Need help? Go back to **App Configuration → API Key** and **App Wallets**.
