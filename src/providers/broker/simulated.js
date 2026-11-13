'use strict';
const crypto = require('node:crypto');

/**
 * Simulated broker: fills instantly at the current bid/ask.
 *
 * Broker provider interface:
 *   name
 *   executeMarket({ symbol, side, qtyUnits }, quote) -> { fillPrice, brokerRef }
 *
 * With a real broker the platform ledger stays the user-facing record, and a
 * reconciliation job should compare it against the broker's account statements.
 */
class SimulatedBroker {
  constructor() {
    this.name = 'simulated';
  }

  executeMarket({ side }, quote) {
    return {
      fillPrice: side === 'buy' ? quote.ask : quote.bid,
      brokerRef: `SIM-${crypto.randomUUID()}`,
    };
  }
}

module.exports = { SimulatedBroker };
