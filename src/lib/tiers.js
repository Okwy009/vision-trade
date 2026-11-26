'use strict';

// Investment tiers. A user's tier is set automatically by how much they have invested in
// portfolios (net amount put in and not yet withdrawn), the way eToro Club tiers follow balance.
// feeMultiplier scales every commission (trades and portfolio investing); spreads still apply.
const TIERS = [
  {
    id: 'startup', name: 'Startup', minCents: 10_000, maxCents: 1_000_000, feeMultiplier: 1, priority: 0,
    portfolios: ['conservative', 'balanced'],
    perks: ['Conservative and Balanced portfolios', 'Standard commission', 'Withdrawals reviewed in standard order', 'Email support'],
  },
  {
    id: 'silver', name: 'Silver', minCents: 1_000_000, maxCents: 5_000_000, feeMultiplier: 0.75, priority: 1,
    portfolios: ['conservative', 'balanced', 'growth'],
    perks: ['Adds the Growth portfolio', '25% off commission', 'Priority support'],
  },
  {
    id: 'gold', name: 'Gold', minCents: 5_000_000, maxCents: 10_000_000, feeMultiplier: 0.5, priority: 2,
    portfolios: ['conservative', 'balanced', 'growth', 'aggressive'],
    perks: ['Adds the Aggressive portfolio', '50% off commission', 'Priority withdrawal review', 'Dedicated account manager'],
  },
  {
    id: 'platinum', name: 'Platinum', minCents: 10_000_000, maxCents: null, feeMultiplier: 0, priority: 3,
    portfolios: ['conservative', 'balanced', 'growth', 'aggressive'],
    perks: ['Every portfolio', 'No commission (market spread still applies)', 'Withdrawals reviewed first', 'Dedicated account manager'],
  },
];

const MIN_INVEST_CENTS = TIERS[0].minCents; // $100

function tierForAmount(cents) {
  let tier = TIERS[0];
  for (const t of TIERS) if (cents >= t.minCents) tier = t;
  return tier;
}

async function investedPrincipal(db, userId) {
  const row = await db.get("SELECT COALESCE(SUM(principal_cents),0) AS p FROM investments WHERE user_id = ? AND status = 'active'", [userId]);
  return Number(row.p);
}

const tierForUser = async (db, userId) => tierForAmount(await investedPrincipal(db, userId));

const publicTier = (t) => ({
  id: t.id, name: t.name, minCents: t.minCents, maxCents: t.maxCents,
  feeDiscountPct: Math.round((1 - t.feeMultiplier) * 100), feeMultiplier: t.feeMultiplier, portfolios: t.portfolios, perks: t.perks,
});

module.exports = { TIERS, MIN_INVEST_CENTS, tierForAmount, tierForUser, investedPrincipal, publicTier };
