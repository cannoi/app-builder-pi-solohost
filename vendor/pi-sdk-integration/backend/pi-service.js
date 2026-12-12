/**
 * Core Pi Platform service (backend)
 * Keep the Server API Key ONLY on the server.
 */

const PI_API_BASE = process.env.PI_API_BASE || 'https://api.minepi.com/v2';

class PiService {
  constructor(apiKey) {
    if (!apiKey) {
      throw new Error('PI_API_KEY is required');
    }
    this.apiKey = apiKey;
  }

  /** Verify user access token via /me */
  async verifyAccessToken(accessToken) {
    const res = await fetch(`${PI_API_BASE}/me`, {
      headers: {
        Authorization: `Bearer ${accessToken}`
      }
    });

    if (!res.ok) {
      const text = await res.text();
      throw new Error(`Pi /me failed: ${res.status} ${text}`);
    }
    return res.json(); // { uid, username, ... }
  }

  /** Approve a U2A payment */
  async approvePayment(paymentId) {
    const res = await fetch(`${PI_API_BASE}/payments/${paymentId}/approve`, {
      method: 'POST',
      headers: {
        Authorization: `Key ${this.apiKey}`
      }
    });

    if (!res.ok) {
      const text = await res.text();
      throw new Error(`Approve failed: ${res.status} ${text}`);
    }
    return res.json();
  }

  /** Complete a U2A payment */
  async completePayment(paymentId, txid) {
    const res = await fetch(`${PI_API_BASE}/payments/${paymentId}/complete`, {
      method: 'POST',
      headers: {
        Authorization: `Key ${this.apiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ txid })
    });

    if (!res.ok) {
      const text = await res.text();
      throw new Error(`Complete failed: ${res.status} ${text}`);
    }
    return res.json();
  }

  /** Get payment details (useful for incomplete recovery) */
  async getPayment(paymentId) {
    const res = await fetch(`${PI_API_BASE}/payments/${paymentId}`, {
      headers: {
        Authorization: `Key ${this.apiKey}`
      }
    });

    if (!res.ok) {
      const text = await res.text();
      throw new Error(`Get payment failed: ${res.status} ${text}`);
    }
    return res.json();
  }
}

module.exports = PiService;
