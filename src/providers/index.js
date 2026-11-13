'use strict';
const { SimulatedMarket } = require('./market/simulated');
const { SimulatedBroker } = require('./broker/simulated');
const { SimulatedPayments } = require('./payments/simulated');
const { INSTRUMENTS } = require('../lib/instruments');

// Provider registry. To go live, add an adapter that implements the same interface
// (see the doc comment in each simulated provider) and register it here, e.g.:
//   market:   'alpaca' | 'polygon' | 'binance'
//   broker:   'alpaca' | 'binance' | an FX/CFD broker's API
//   payments: 'paystack' | 'flutterwave' | 'stripe'
// Real money also requires the licences, KYC/AML checks and custody arrangements your regulator requires.
const registry = {
  market: { simulated: (cfg) => new SimulatedMarket({ instruments: INSTRUMENTS, ...cfg.sim }) },
  broker: { simulated: () => new SimulatedBroker() },
  payments: { simulated: () => new SimulatedPayments() },
};

function createProviders(config) {
  const pick = (kind) => {
    const name = config.providers[kind];
    const factory = registry[kind][name];
    if (!factory) throw new Error(`Unknown ${kind} provider "${name}". Available: ${Object.keys(registry[kind]).join(', ')}`);
    return factory(config);
  };
  return { market: pick('market'), broker: pick('broker'), payments: pick('payments') };
}

module.exports = { createProviders, registry };
