/**
 * Core Pi Platform service (ESM)
 * Keep the Server API Key ONLY on the server.
 */
const PI_API_BASE = process.env.PI_API_BASE || 'https://api.minepi.com/v2';

export class PiService {
  constructor(apiKey) {
    if (!apiKey) throw new Error('PI_API_KEY is required');
    this.apiKey = apiKey;
  }

  async verifyAccessToken(accessToken) {
    const res = await fetch(`${PI_API_BASE}/me`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!res.ok) throw new Error(`Pi /me failed: ${res.status} ${await res.text()}`);
    return res.json();
  }

  async approvePayment(paymentId) {
    const res = await fetch(`${PI_API_BASE}/payments/${paymentId}/approve`, {
      method: 'POST',
      headers: { Authorization: `Key ${this.apiKey}` },
    });
    if (!res.ok) throw new Error(`Approve failed: ${res.status} ${await res.text()}`);
    return res.json();
  }

  async completePayment(paymentId, txid) {
    const res = await fetch(`${PI_API_BASE}/payments/${paymentId}/complete`, {
      method: 'POST',
      headers: {
        Authorization: `Key ${this.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ txid }),
    });
    if (!res.ok) throw new Error(`Complete failed: ${res.status} ${await res.text()}`);
    return res.json();
  }

  async getPayment(paymentId) {
    const res = await fetch(`${PI_API_BASE}/payments/${paymentId}`, {
      headers: { Authorization: `Key ${this.apiKey}` },
    });
    if (!res.ok) throw new Error(`Get payment failed: ${res.status} ${await res.text()}`);
    return res.json();
  }
}

export default PiService;
