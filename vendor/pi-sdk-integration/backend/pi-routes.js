/**
 * Express-style routes for Pi Authentication + Payments
 * Mount under /api/pi
 *
 * Required environment:
 *   PI_API_KEY=...          (user’s own Server API Key)
 */

const express = require('express');
const PiService = require('./pi-service');

function createPiRouter(options = {}) {
  const router = express.Router();
  const apiKey = options.apiKey || process.env.PI_API_KEY;

  if (!apiKey) {
    console.warn('[PiRoutes] PI_API_KEY is missing – payments will fail');
  }

  const pi = new PiService(apiKey);

  // ── Auth: verify accessToken ──────────────────────────────────────
  router.post('/auth', async (req, res) => {
    try {
      const { accessToken } = req.body;
      if (!accessToken) {
        return res.status(400).json({ error: 'accessToken required' });
      }

      const user = await pi.verifyAccessToken(accessToken);

      // Here you would normally create your own session / JWT
      // keyed by user.uid (app-specific)
      res.json({
        uid: user.uid,
        username: user.username,
        // add any extra fields you need
      });
    } catch (err) {
      console.error('[PiRoutes] /auth error', err.message);
      res.status(401).json({ error: err.message });
    }
  });

  // ── Approve payment ───────────────────────────────────────────────
  router.post('/payments/approve', async (req, res) => {
    try {
      const { paymentId } = req.body;
      if (!paymentId) {
        return res.status(400).json({ error: 'paymentId required' });
      }

      // Optional: validate the order against your own DB before approving
      const result = await pi.approvePayment(paymentId);
      res.json(result);
    } catch (err) {
      console.error('[PiRoutes] approve error', err.message);
      res.status(500).json({ error: err.message });
    }
  });

  // ── Complete payment ──────────────────────────────────────────────
  router.post('/payments/complete', async (req, res) => {
    try {
      const { paymentId, txid } = req.body;
      if (!paymentId || !txid) {
        return res.status(400).json({ error: 'paymentId and txid required' });
      }

      const result = await pi.completePayment(paymentId, txid);

      // >>> ONLY after successful complete should you unlock the feature
      // Example: mark order as paid, grant premium, etc.

      res.json(result);
    } catch (err) {
      console.error('[PiRoutes] complete error', err.message);
      res.status(500).json({ error: err.message });
    }
  });

  // ── Incomplete payment recovery (rulebook: GET status then complete/cancel) ──
  router.post('/payments/incomplete', async (req, res) => {
    try {
      const paymentId = req.body.paymentId || req.body.identifier || req.body.payment?.identifier;
      const txid = req.body.txid || req.body.transaction?.txid || req.body.payment?.transaction?.txid;
      if (!paymentId) {
        return res.status(400).json({ error: 'paymentId required' });
      }

      // Fetch on-chain / platform status first
      let platformPayment = null;
      try {
        platformPayment = await pi.getPayment(paymentId);
      } catch (e) {
        console.warn('[PiRoutes] getPayment failed', e.message);
      }

      const status = String(platformPayment?.status || '').toLowerCase();
      const resolvedTxid = txid || platformPayment?.transaction?.txid || platformPayment?.txid;

      if (resolvedTxid && (status === 'developer_approved' || status === 'user_completed' || !status || status.includes('approved'))) {
        const result = await pi.completePayment(paymentId, resolvedTxid);
        return res.json({ action: 'completed', result, platformStatus: status || null });
      }

      if (status === 'completed' || status === 'finished') {
        return res.json({ action: 'already_completed', platformStatus: status, result: platformPayment });
      }

      // No txid and not completable — leave for next login / manual review (do not invent cancel without user intent)
      res.json({
        action: 'pending_review',
        message: 'Incomplete payment has no txid yet or is not ready to complete',
        platformStatus: status || null,
      });
    } catch (err) {
      console.error('[PiRoutes] incomplete error', err.message);
      res.status(500).json({ error: err.message });
    }
  });

  return router;
}

module.exports = createPiRouter;
