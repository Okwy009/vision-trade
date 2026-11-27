# Vision Trade

A multi-asset trading platform where users can **deposit, invest, trade and withdraw** across **forex, crypto, stocks and commodities**.

It runs today on **simulated money and simulated prices**. Every external dependency (market data, order execution, payments) sits behind a provider interface, so you can swap in real providers later without touching the trading, wallet or UI code.

## Quick start

Requires **Node.js 22.5+** (uses the built-in `node:sqlite`; Express is the only dependency).

```bash
npm install
cp .env.example .env      # optional
npm start                 # http://localhost:3000
npm test                  # API + ledger tests
```

A default admin account is created on first start: `admin@vision.local` / `admin12345` (set `ADMIN_EMAIL` / `ADMIN_PASSWORD` to change it; **always** change it outside local dev).

Docker:

```bash
docker build -t vision-trade .
docker run -p 3000:3000 -v vision-data:/data -e JWT_SECRET=$(openssl rand -hex 32) -e ADMIN_PASSWORD=... vision-trade
```

## Connected to the main website

Vision Trade shares login with the Neodrive / Vision Enterprise site through **Supabase Auth**: a "Trade" link there opens this app already signed in. Set `SUPABASE_URL`, `SUPABASE_ANON_KEY` and `MAIN_SITE_URL` to turn it on. **See [SETUP.md](SETUP.md)** for local setup in VS Code, Supabase, and deploying to Render + Vercel.

## Features

| Area | What users can do |
|---|---|
| Accounts | Register, sign in/out (HttpOnly session cookie, scrypt password hashing) |
| Markets | 15 instruments across 4 asset classes with live bid/ask streamed over SSE |
| Trading | Market orders by USD amount or quantity; limit orders that hold funds/units until filled or cancelled; fractional quantities; per-instrument commission + spread |
| Portfolio | Equity, available/held cash, positions with average cost, unrealised and realised P&L, all-time P&L vs net deposits |
| Invest | Recurring buys (auto-invest / dollar-cost averaging): hourly, daily, weekly, monthly; pause/resume/delete |
| Wallet | Four methods: Nigerian bank transfer, card (instant, 1.5% fee), USDT (TRC20/ERC20) and international wire. Bank/wire/USDT deposits get payment instructions with a unique reference and are credited when an admin confirms receipt. Withdrawals go only to saved payout accounts (validated NUBAN / USDT address / SWIFT+IBAN), show the fee and amount received up front, are held until an admin approves, and can be cancelled while under review. Cards are deposit-only. |
| Admin | Overview stats, deposits-to-confirm queue (credit the amount actually received), withdrawal queue with full payout details, fees and a "new account" flag, suspend/reactivate users, audit log API |

## Architecture

```
src/
  server.js            entry point
  app.js               wires DB, providers, services, routes
  config.js            env-driven config (+ minimal .env loader)
  db.js                SQLite schema, transactions (nested via savepoints), audit log
  lib/
    ledger.js          append-only cash ledger: credit / debit / hold / release / consumeHeld
    money.js           integer cents + quantities scaled by 1e8 (no float money)
    instruments.js     instrument catalogue (asset class, fees, spread, quantity step)
    auth.js            password hashing, signed session tokens, auth middleware
    http.js            security headers, CSRF guard, rate limiting, validators
  providers/
    index.js           provider registry (choose with MARKET_/BROKER_/PAYMENTS_PROVIDER)
    market/simulated.js    GBM price simulator
    broker/simulated.js    instant fills at bid/ask
    payments/simulated.js  instant deposits, payouts on approval
  services/
    trading.js         orders, fills, limit matching on every tick, portfolio
    wallet.js          deposits, withdrawals, reviews, transactions
    autoinvest.js      recurring-buy scheduler
  routes/api.js        REST API
public/                vanilla-JS single-page app (no build step)
test/api.test.js       end-to-end API tests incl. ledger reconciliation
```

### Money model

- Cash lives in an **append-only ledger** with two buckets per user: `cash` (available) and `held` (reserved for open limit buys and pending withdrawals). Balances are `SUM(amount_cents)`; entries are never edited.
- All amounts are **integer cents**; quantities are **integers scaled by 1e8**.
- Every state change (order + ledger + position) happens in **one SQLite transaction**, so a failed step leaves nothing half-written.
- Orders and withdrawals accept an **idempotency key** (`clientOrderId` / `idempotencyKey`) so retries never double-spend.
- The test suite checks that held cash always equals open order holds plus pending withdrawals.

Positions are spot-style (buy then sell; no shorting, leverage or margin). Every instrument is quoted in USD so the cash account stays single-currency.

## API

All write endpoints need `Content-Type: application/json`. Money in responses is in cents.

| Method | Path | Body / notes |
|---|---|---|
| POST | `/api/auth/register` | `{ name, email, password }` |
| POST | `/api/auth/login` | `{ email, password }` |
| POST | `/api/auth/logout` | |
| GET | `/api/auth/me` | |
| GET | `/api/config` | public settings for the sign-in screen |
| POST | `/api/auth/supabase` | `{ accessToken }` from the main site, exchanged for a trading session |
| GET | `/api/instruments` | quotes + 10-min change |
| GET | `/api/instruments/:symbol/history` | URL-encode symbols like `EUR%2FUSD` |
| GET | `/api/stream/prices` | Server-Sent Events |
| GET | `/api/portfolio` | |
| GET | `/api/orders?status=&limit=` | |
| POST | `/api/orders` | `{ symbol, side: buy\|sell, type: market\|limit, quantity \| amount, limitPrice?, clientOrderId? }` |
| DELETE | `/api/orders/:id` | cancel an open order |
| GET | `/api/wallet` | balances, deposits, withdrawals, payout accounts, methods catalog, transactions, limits |
| POST | `/api/wallet/deposits` | `{ method: bank_ng\|card\|crypto_usdt\|wire_usd, amount, network? }` |
| POST / DELETE | `/api/wallet/deposits/:id/sent`, `/api/wallet/deposits/:id` | user marks a manual deposit as sent / cancels it |
| POST / DELETE | `/api/wallet/payout-methods`, `/api/wallet/payout-methods/:id` | `{ type, details }` save or remove a payout account |
| GET / POST | `/api/admin/deposits?status=pending`, `/api/admin/deposits/:id/review` | `{ decision: confirm\|reject, receivedAmount?, note? }` |
| POST | `/api/wallet/deposits` | `{ amount }` (USD) |
| POST | `/api/wallet/withdrawals` | `{ amount, destination, idempotencyKey? }` |
| DELETE | `/api/wallet/withdrawals/:id` | cancel while pending |
| GET/POST | `/api/plans` | `{ symbol, amount, interval, runNow? }` |
| PATCH/DELETE | `/api/plans/:id` | `{ active }` |
| GET | `/api/admin/overview`, `/api/admin/users`, `/api/admin/withdrawals`, `/api/admin/audit` | admin only |
| PATCH | `/api/admin/users/:id` | `{ status: active\|suspended }` |
| POST | `/api/admin/withdrawals/:id/review` | `{ decision: approve\|reject, note? }` |
| POST | `/api/webhooks/payments` | for real payment providers (signature-verified by the adapter) |

## Going from simulated to real money

The code is ready for it; the business side is the bigger job. In order:

1. **Licensing and legal.** Taking customer deposits and offering trading needs authorisation in each country you serve (in Nigeria, the SEC for securities/crypto exchange activity and CBN rules for payments/FX). Many platforms start as an introducing broker on top of a licensed partner. Get legal advice before taking real deposits.
2. **KYC/AML.** Add identity verification (e.g. Smile ID, Sumsub, Onfido) before deposits/withdrawals, sanctions screening, and transaction monitoring. A `kyc_status` gate on the wallet routes is the natural hook.
3. **Market data.** Implement the market interface in `providers/market/` (e.g. Polygon/Alpaca for stocks, an exchange WebSocket for crypto, an FX feed) and register it in `providers/index.js`. Respect real trading hours.
4. **Execution.** Implement `executeMarket` against a broker/exchange API (e.g. Alpaca for US stocks, Binance/Coinbase for crypto, an FX/CFD broker). Handle partial fills, rejections and async fills, and add a daily reconciliation job against the broker's statements.
5. **Payments.** Implement `createDeposit` (return a checkout URL with status `pending`), `verifyWebhook` (check the signature) and `createPayout` for e.g. Paystack, Flutterwave or Stripe. The webhook route and idempotent `confirmDeposit` already exist.
6. **Infrastructure.** Move from SQLite to Postgres for multi-instance deployments, put the rate limiter on Redis, add 2FA, email verification, password reset, structured logging, backups and monitoring. Get a security review/pen test before launch.

## Configuration

See `.env.example`. Key settings: `JWT_SECRET` (required in production), `ADMIN_EMAIL`/`ADMIN_PASSWORD`, `*_PROVIDER`, `SIM_VOL_MULTIPLIER` (how lively the demo prices are), and the limits in `src/config.js` (min/max deposit, daily withdrawal cap, order size bounds).
