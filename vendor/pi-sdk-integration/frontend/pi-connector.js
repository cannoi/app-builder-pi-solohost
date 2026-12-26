/**
 * PiConnector – Official-ready wrapper for Pi Network SDK
 * Designed for App Builder for Pi SoloHost
 *
 * Usage:
 *   const pi = new PiConnector({ sandbox: true });
 *   await pi.init();
 *   const user = await pi.authenticate();
 *   await pi.createPayment({ amount: 1, memo: "Premium", metadata: { plan: "pro" } });
 */

class PiConnector {
  /**
   * @param {Object} options
   * @param {boolean} [options.sandbox=true] - Use Testnet / Test-Pi
   * @param {string}  [options.backendBase='/api/pi'] - Backend prefix
   * @param {string[]} [options.scopes=['username','payments']] 
   */
  constructor(options = {}) {
    this.sandbox = options.sandbox !== false; // default true for safety
    this.backendBase = options.backendBase || '/api/pi';
    this.scopes = options.scopes || ['username', 'payments'];
    this.accessToken = null;
    this.user = null;
    this._initialized = false;
  }

  /** Load SDK + init. Call once on app start. */
  async init() {
    if (this._initialized) return;

    // Ensure SDK script is present
    if (!window.Pi) {
      await this._loadScript('https://sdk.minepi.com/pi-sdk.js');
    }

    await window.Pi.init({
      version: '2.0',
      sandbox: this.sandbox
    });

    this._initialized = true;
    console.log('[PiConnector] Initialized', this.sandbox ? '(Sandbox)' : '(Mainnet)');
  }

  /**
   * Authenticate user with Pi.
   * Automatically recovers incomplete payments.
   * @returns {Promise<{uid: string, username: string, accessToken: string}>}
   */
  async authenticate() {
    await this.init();

    const authResult = await window.Pi.authenticate(
      this.scopes,
      (payment) => this._onIncompletePaymentFound(payment)
    );

    this.accessToken = authResult.accessToken;
    this.user = authResult.user;

    // Server-side verification (mandatory)
    const verified = await this._verifyOnServer(this.accessToken);
    if (!verified) {
      throw new Error('Server verification failed');
    }

    return {
      uid: this.user.uid,
      username: this.user.username,
      accessToken: this.accessToken
    };
  }

  /**
   * Create a User-to-App payment.
   * @param {Object} paymentData
   * @param {number} paymentData.amount
   * @param {string} paymentData.memo
   * @param {Object} [paymentData.metadata]
   * @returns {Promise<void>}
   */
  createPayment(paymentData) {
    if (!this.accessToken) {
      throw new Error('User must be authenticated before creating a payment');
    }

    return new Promise((resolve, reject) => {
      window.Pi.createPayment(paymentData, {
        onReadyForServerApproval: async (paymentId) => {
          try {
            await this._callBackend('/payments/approve', { paymentId });
          } catch (err) {
            console.error('[PiConnector] Approve failed', err);
            reject(err);
          }
        },

        onReadyForServerCompletion: async (paymentId, txid) => {
          try {
            const result = await this._callBackend('/payments/complete', { paymentId, txid });
            // Only resolve after successful complete
            resolve(result);
          } catch (err) {
            console.error('[PiConnector] Complete failed', err);
            reject(err);
          }
        },

        onCancel: (paymentId) => {
          console.log('[PiConnector] Payment cancelled', paymentId);
          reject(new Error('Payment cancelled by user'));
        },

        onError: (error, payment) => {
          console.error('[PiConnector] Payment error', error, payment);
          reject(error);
        }
      });
    });
  }

  /** Optional: native Pi share dialog */
  async share(data) {
    if (window.Pi && window.Pi.share) {
      return window.Pi.share(data);
    }
    // Fallback
    if (navigator.share) {
      return navigator.share(data);
    }
    console.warn('[PiConnector] Share not available');
  }

  // ─── Internal helpers ───────────────────────────────────────────────

  async _verifyOnServer(accessToken) {
    const res = await fetch(`${this.backendBase}/auth`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ accessToken })
    });

    if (!res.ok) return false;
    const data = await res.json();
    return data && data.uid;
  }

  async _onIncompletePaymentFound(payment) {
    console.log('[PiConnector] Incomplete payment found', payment.identifier);
    try {
      // Let backend decide: complete or cancel
      await this._callBackend('/payments/incomplete', {
        paymentId: payment.identifier,
        txid: payment.transaction?.txid
      });
    } catch (err) {
      console.warn('[PiConnector] Could not recover incomplete payment', err);
    }
  }

  async _callBackend(path, body) {
    const res = await fetch(`${this.backendBase}${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${this.accessToken}`
      },
      body: JSON.stringify(body)
    });

    if (!res.ok) {
      const text = await res.text();
      throw new Error(`Backend error ${res.status}: ${text}`);
    }
    return res.json();
  }

  _loadScript(src) {
    return new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = src;
      s.onload = resolve;
      s.onerror = reject;
      document.head.appendChild(s);
    });
  }
}

// Export for module systems
if (typeof module !== 'undefined' && module.exports) {
  module.exports = PiConnector;
}
window.PiConnector = PiConnector;
