'use strict';
const crypto = require('node:crypto');

/**
 * Simulated payments never collect money: deposits wait for admin approval, and payouts
 * succeed only when an admin approves them.
 *
 * Payments provider interface:
 *   name
 *   createDeposit({ userId, email, amountCents }) -> { status: 'succeeded'|'pending', reference, checkoutUrl? }
 *       'pending' means the user is redirected to checkoutUrl and the provider later calls
 *       POST /api/webhooks/payments, which runs wallet.confirmDeposit(reference, status).
 *   verifyWebhook(req) -> { reference, status } | null   (check the provider's signature!)
 *   createPayout({ withdrawalId, amountCents, destination }) -> { status: 'completed'|'failed', reference }
 */
class SimulatedPayments {
  constructor() {
    this.name = 'simulated';
  }

  createDeposit() {
    return { status: 'pending', reference: `SIMDEP-${crypto.randomUUID()}` };
  }

  verifyWebhook() {
    return null; // simulated deposits never need a webhook
  }

  createPayout() {
    return { status: 'completed', reference: `SIMPAY-${crypto.randomUUID()}` };
  }
}

module.exports = { SimulatedPayments };
