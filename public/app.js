// Vision Trade — single-page frontend (no build step).
import { LEARN, LEGAL, COMPANY } from './content.js';
// All dynamic text goes through html`` which escapes interpolated values.

const HIDE_BALANCES_KEY = 'vt_hide_balances';
let savedHideBalances = false;
try {
  const savedPreference = localStorage.getItem(HIDE_BALANCES_KEY);
  savedHideBalances = savedPreference === null
    ? localStorage.getItem('visionTrade.hideBalances') === 'true'
    : savedPreference === '1';
} catch (err) {
  console.warn('Could not read the balance visibility preference:', err);
}
const state = { user: null, quotes: new Map(), instruments: [], view: null, sse: null, hideBalances: savedHideBalances, adminPreviewUserId: null };

// ---------- utilities ----------
class Raw { constructor(s) { this.s = s; } }
const raw = (s) => new Raw(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const part = (v) => (v instanceof Raw ? v.s : Array.isArray(v) ? v.map(part).join('') : esc(v));
const html = (strings, ...vals) => raw(strings.reduce((out, s, i) => out + s + (i < vals.length ? part(vals[i]) : ''), ''));

const usdFmt = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const fmt = {
  usd: (cents) => state.user && state.hideBalances ? '••••••' : usdFmt.format((cents || 0) / 100),
  signedUsd: (cents) => state.user && state.hideBalances ? '••••••' : (cents > 0 ? '+' : '') + usdFmt.format((cents || 0) / 100),
  price(p, symbol) {
    if (p == null) return '—';
    const inst = state.instruments.find((i) => i.symbol === symbol);
    const d = inst?.assetClass === 'forex' ? 5 : p < 10 ? 4 : 2;
    return p.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
  },
  qty: (q) => Number(q).toLocaleString('en-US', { maximumFractionDigits: 8 }),
  pct: (n) => (n >= 0 ? '+' : '') + n.toFixed(2) + '%',
  date: (s) => (s ? new Date(s).toLocaleString() : '—'),
  cls(n) {
    if (state.user && state.hideBalances) return '';
    return n > 0 ? 'up' : n < 0 ? 'down' : '';
  },
};

function balanceUsd(cents, signed = false, maskable = false) {
  if (maskable && state.user && state.hideBalances) return '••••••';
  return signed ? fmt.signedUsd(cents) : fmt.usd(cents);
}

function balanceToggleButton() {
  const icon = state.hideBalances
    ? raw('<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 3l18 18M10.6 10.6a2 2 0 002.8 2.8M9.9 5.2A10.7 10.7 0 0112 5c6.4 0 10 7 10 7a15.7 15.7 0 01-3.1 3.8M6.2 6.2C3.5 8 2 12 2 12s3.6 7 10 7a10.7 10.7 0 004.1-.8" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>')
    : raw('<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z" fill="none" stroke="currentColor" stroke-width="1.8"/><circle cx="12" cy="12" r="3" fill="none" stroke="currentColor" stroke-width="1.8"/></svg>');
  const label = state.hideBalances ? 'Show balances' : 'Hide balances';
  return html`<button type="button" class="balance-toggle" data-toggle-balances aria-label="${label}" title="${label}" aria-pressed="${state.hideBalances}">${icon}</button>`;
}

function bindBalanceToggle(main, reload) {
  const button = $('[data-toggle-balances]');
  if (!button) return;
  button.onclick = () => {
    state.hideBalances = !state.hideBalances;
    const formValues = $$('input, select, textarea', main).map((control) => ({
      tagName: control.tagName,
      name: control.name,
      value: control.value,
      checked: control.checked,
    }));
    try {
      localStorage.setItem(HIDE_BALANCES_KEY, state.hideBalances ? '1' : '0');
    } catch (err) {
      console.warn('Could not save the balance visibility preference:', err);
    }
    reload().then(() => {
      const controls = $$('input, select, textarea', $('#main') || main);
      formValues.forEach((saved, index) => {
        const control = controls[index];
        if (!control || control.tagName !== saved.tagName || control.name !== saved.name) return;
        control.value = saved.value;
        if ('checked' in control) control.checked = saved.checked;
      });
    }).catch((err) => toast(err.message, true));
  };
}

async function api(method, path, body) {
  const res = await fetch('/api' + path, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
    credentials: 'same-origin',
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && path !== '/auth/login' && state.user) {
    state.user = null;
    location.hash = '#/login';
  }
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

let toastTimer;
function toast(msg, isError = false) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.className = 'toast' + (isError ? ' error' : '');
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), 3500);
}

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : String(Date.now() + Math.random())).replace(/[^A-Za-z0-9-]/g, '');
const symHash = (s) => '#/trade/' + encodeURIComponent(s);
const badge = (s) => html`<span class="badge ${s}">${s}</span>`;

function onSubmit(form, fn) {
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = $('button[type=submit]', form);
    if (btn) btn.disabled = true;
    try {
      await fn(Object.fromEntries(new FormData(form)));
    } catch (err) {
      toast(err.message, true);
    } finally {
      if (btn) btn.disabled = false;
    }
  });
}

// ---------- live prices ----------
function connectPrices() {
  if (state.sse) return;
  state.sse = new EventSource('/api/stream/prices');
  state.sse.onmessage = (e) => {
    const quotes = JSON.parse(e.data);
    for (const q of quotes) state.quotes.set(q.symbol, q);
    state.view?.onTick?.(quotes);
  };
}

const LOGO = raw('<div class="logo"><svg viewBox="0 0 24 24"><path d="M3 17l6-6 4 4 8-9" stroke="#04201d" stroke-width="3" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg></div>');

// ---------- auth screens ----------
async function loadConfig() {
  if (!state.config) state.config = await api('GET', '/config').catch(() => ({ sharedLogin: false, localSignup: true, mainSiteUrl: null }));
  return state.config;
}

async function renderAuth(mode) {
  const cfg = await loadConfig();
  if (mode === 'register' && !cfg.localSignup) { location.hash = '#/login'; return; }
  const isLogin = mode === 'login';
  const mainLogin = cfg.mainSiteUrl ? `${cfg.mainSiteUrl}/account.html?next=trade` : null;
  const showShared = isLogin && cfg.sharedLogin && mainLogin;
  document.getElementById('app').innerHTML = html`
    <div class="auth">
      <div class="card">
        <a href="#/" class="small lp-back">← Home</a>
        <div class="brand">${LOGO}<span>Vision Trade</span></div>
        <p>${isLogin ? 'Sign in to your account' : 'Create your trading account'}</p>
        ${showShared ? html`
          <a href="${mainLogin}"><button class="primary block" type="button">Continue with your Vision Enterprise account</button></a>
          <div class="divider small muted">or sign in with a trading-only account</div>` : ''}
        <form id="authForm">
          ${isLogin ? '' : html`<div class="field"><label>Full name</label><input name="name" required maxlength="80" autocomplete="name"></div>`}
          <div class="field"><label>Email</label><input name="email" type="email" required autocomplete="email"></div>
          <div class="field"><label>Password</label><input name="password" type="password" required minlength="${isLogin ? 1 : 8}" autocomplete="${isLogin ? 'current-password' : 'new-password'}"></div>
          ${isLogin ? '' : html`<p class="small muted">By creating an account you agree to our <a href="#/legal/terms">Terms of Service</a> and <a href="#/legal/privacy">Privacy Policy</a>, and confirm you have read the <a href="#/legal/risk">Risk Disclosure</a>.</p>`}
          <div class="field"><button class="${showShared ? '' : 'primary '}block" type="submit">${isLogin ? 'Sign in' : 'Create account'}</button></div>
          <div class="err" id="authErr"></div>
        </form>
        <div class="small muted">${
          isLogin
            ? cfg.localSignup ? html`No account? <a href="#/register">Create one</a>` : mainLogin ? html`New here? <a href="${cfg.mainSiteUrl}/account.html?next=trade&amp;mode=register">Create your account on Vision Enterprise</a>` : ''
            : html`Have an account? <a href="#/login">Sign in</a>`
        }</div>
      </div>
    </div>`.s;
  const form = $('#authForm');
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const { user } = await api('POST', isLogin ? '/auth/login' : '/auth/register', Object.fromEntries(new FormData(form)));
      state.user = user;
      location.hash = isLogin ? '#/dashboard' : '#/wallet';
      if (!isLogin) toast('Welcome! Add demo funds to start trading.');
    } catch (err) {
      $('#authErr').textContent = err.message;
    }
  });
}

// ---------- shell ----------
const NAV = [
  ['dashboard', 'Dashboard'],
  ['markets', 'Markets'],
  ['portfolios', 'Invest'],
  ['orders', 'Orders'],
  ['wallet', 'Wallet'],
  ['invest', 'Auto-invest'],
  ['learn', 'Learn'],
  ['support', 'Support'],
];

function renderShell(active) {
  const nav = [...NAV, ...(state.user.role === 'admin' ? [['admin', 'Admin']] : [])];
  document.getElementById('app').innerHTML = html`
    <div class="shell">
      <aside class="side">
        <div class="side-brand"><div class="brand">${LOGO}<span>Vision Trade</span></div>${balanceToggleButton()}</div>
        <nav class="nav">${nav.map(([k, label]) => html`<a href="#/${k}" class="${k === active ? 'active' : ''}">${label}</a>`)}</nav>
        <div class="who">
          ${state.config?.mainSiteUrl ? html`<a class="small" href="${state.config.mainSiteUrl}">← Vision Enterprise</a>` : ''}
          <div>${state.user.name}</div>
          <div>${state.user.email}</div>
          <button class="link small" id="logout">Sign out</button>
          <div class="legal-links small"><a href="#/legal/terms">Terms</a><a href="#/legal/privacy">Privacy</a><a href="#/legal/risk">Risk</a></div>
        </div>
      </aside>
      <main class="main" id="main"></main>
    </div>`.s;
  const main = $('#main');
  bindBalanceToggle(main, router);
  $('#logout').onclick = async () => {
    await api('POST', '/auth/logout').catch(() => {});
    state.user = null;
    location.hash = '#/';
  };
  return main;
}

// ---------- views ----------
const views = {};

views.dashboard = async (main) => {
  const load = async () => {
    const [p, { orders }] = await Promise.all([api('GET', '/portfolio'), api('GET', '/orders?limit=8')]);
    main.innerHTML = html`
      <div class="top"><h1>Dashboard</h1><div class="spacer"></div><a href="#/markets"><button class="primary">Trade</button></a></div>
      <div class="grid cols-4">
        <div class="card stat"><div class="label">Total equity</div><div class="value num">${balanceUsd(p.equityCents, false, true)}</div></div>
        <div class="card stat"><div class="label">Available cash</div><div class="value num">${balanceUsd(p.cashCents, false, true)}</div>
          ${p.heldCents || state.hideBalances ? html`<div class="small muted">${balanceUsd(p.heldCents, false, true)} on hold</div>` : ''}</div>
        <div class="card stat"><div class="label">Invested</div><div class="value num">${balanceUsd(p.investedCents + p.plansCents, false, true)}</div>
          <div class="small muted">${balanceUsd(p.plansCents, false, true)} in portfolios · <a href="#/portfolios">${p.tier.name} tier</a></div></div>
        <div class="card stat"><div class="label">All-time P&amp;L</div><div class="value num ${state.hideBalances ? '' : fmt.cls(p.totalPnlCents)}">${balanceUsd(p.totalPnlCents, true, true)}</div>
          <div class="small muted">${balanceUsd(p.netDepositsCents, false, true)} net deposits</div></div>
      </div>
      <div class="card">
        <h2>Holdings</h2>
        <div class="table-wrap"><table>
          <thead><tr><th>Asset</th><th class="right">Quantity</th><th class="right">Avg price</th><th class="right">Price</th><th class="right">Value</th><th class="right">Unrealised P&amp;L</th><th class="right">Realised</th></tr></thead>
          <tbody>${
            p.positions.length
              ? p.positions.map((x) => html`<tr class="clickable" data-go="${symHash(x.symbol)}">
                  <td><strong>${x.symbol}</strong> <span class="muted small">${x.name}</span></td>
                  <td class="right num">${fmt.qty(x.quantity)}</td>
                  <td class="right num">${x.avgPrice ? fmt.price(x.avgPrice, x.symbol) : '—'}</td>
                  <td class="right num">${fmt.price(x.price, x.symbol)}</td>
                  <td class="right num">${balanceUsd(x.marketValueCents, false, true)}</td>
                  <td class="right num ${state.hideBalances ? '' : fmt.cls(x.unrealizedPnlCents)}">${balanceUsd(x.unrealizedPnlCents, true, true)}</td>
                  <td class="right num ${state.hideBalances ? '' : fmt.cls(x.realizedPnlCents)}">${balanceUsd(x.realizedPnlCents, true, true)}</td></tr>`)
              : html`<tr><td colspan="7" class="empty">No holdings yet. ${p.cashCents || state.hideBalances ? html`<a href="#/markets">Browse markets</a>` : html`<a href="#/wallet">Deposit demo funds</a> to get started.`}</td></tr>`
          }</tbody>
        </table></div>
      </div>
      <div class="card">
        <div class="row"><h2>Recent orders</h2><div class="spacer"></div><a href="#/orders" class="small">View all</a></div>
        ${ordersTable(orders, false, false, true)}
      </div>`.s;
    $$('[data-go]', main).forEach((tr) => (tr.onclick = () => (location.hash = tr.dataset.go)));
  };
  await load();
  const t = setInterval(() => load().catch(() => {}), 5000);
  return { unmount: () => clearInterval(t) };
};

async function renderAdminUserDashboard(main, userId) {
  const load = async () => {
    const { user, portfolio: p, orders, wallet: w } = await api('GET', `/admin/users/${userId}/dashboard`);
    const activity = [
      ...w.deposits.map((d) => ({ kind: 'Deposit', reference: d.reference, amountCents: d.amountCents, createdAt: d.createdAt, status: statusBadge(depositStatus(d)) })),
      ...w.withdrawals.map((x) => ({ kind: 'Withdrawal', reference: x.reference, amountCents: x.amountCents, createdAt: x.createdAt, status: statusBadge(withdrawalStatus(x)) })),
    ].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
    const usdToCents = (value, label, signed = false) => {
      const text = value.trim();
      const pattern = signed ? /^-?\d+(?:\.\d{1,2})?$/ : /^\d+(?:\.\d{1,2})?$/;
      if (!pattern.test(text)) throw new Error(`Enter a valid ${label} in USD with up to two decimal places`);
      const cents = Math.round(Number(text) * 100);
      if (!Number.isSafeInteger(cents)) throw new Error(`${label} is out of range`);
      return cents;
    };

    main.innerHTML = html`
      <div class="card">
        <div class="row wrap">
          <div><strong>Viewing dashboard for ${user.email}</strong><div class="small muted">${user.name}</div></div>
          <span class="spacer"></span><button class="small" data-preview-back>Back to Admin</button>
        </div>
      </div>
      <div class="card">
        <h2>Admin balance controls</h2>
        <div class="row wrap">
          <label>Available Cash ($)<input aria-label="Available cash for ${user.email}" data-preview-cash type="${state.hideBalances ? 'password' : 'number'}" min="0" step="0.01" value="${(p.cashCents / 100).toFixed(2)}"></label>
          <label>Manual P&amp;L ($)<input aria-label="Manual P&amp;L for ${user.email}" data-preview-pnl type="${state.hideBalances ? 'password' : 'number'}" step="0.01" value="${(p.totalPnlCents / 100).toFixed(2)}"></label>
          <button class="small" data-preview-save-cash>Save cash</button>
          <button class="small" data-preview-save-pnl>Save P&amp;L</button>
          <button class="small primary" data-preview-save-both>Save both</button>
        </div>
      </div>
      <div class="grid cols-4">
        <div class="card stat"><div class="label">Total equity</div><div class="value num">${balanceUsd(p.equityCents, false, true)}</div></div>
        <div class="card stat"><div class="label">Available cash</div><div class="value num">${balanceUsd(p.cashCents, false, true)}</div><div class="small muted">${balanceUsd(p.heldCents, false, true)} on hold</div></div>
        <div class="card stat"><div class="label">Invested</div><div class="value num">${balanceUsd(p.investedCents + p.plansCents, false, true)}</div><div class="small muted">${p.tier.name} tier</div></div>
        <div class="card stat"><div class="label">All-time P&amp;L</div><div class="value num ${state.hideBalances ? '' : fmt.cls(p.totalPnlCents)}">${balanceUsd(p.totalPnlCents, true, true)}</div><div class="small muted">${balanceUsd(p.netDepositsCents, false, true)} net deposits</div></div>
      </div>
      <div class="card"><h2>Holdings</h2>${p.positions.length
        ? html`<div class="table-wrap"><table><thead><tr><th>Asset</th><th class="right">Quantity</th><th class="right">Avg price</th><th class="right">Price</th><th class="right">Value</th><th class="right">Unrealised P&amp;L</th><th class="right">Realised</th></tr></thead><tbody>${p.positions.map((x) => html`
            <tr><td><strong>${x.symbol}</strong> <span class="muted small">${x.name}</span></td><td class="right num">${fmt.qty(x.quantity)}</td>
              <td class="right num">${x.avgPrice ? fmt.price(x.avgPrice, x.symbol) : '—'}</td><td class="right num">${fmt.price(x.price, x.symbol)}</td>
              <td class="right num">${balanceUsd(x.marketValueCents, false, true)}</td><td class="right num ${state.hideBalances ? '' : fmt.cls(x.unrealizedPnlCents)}">${balanceUsd(x.unrealizedPnlCents, true, true)}</td>
              <td class="right num ${state.hideBalances ? '' : fmt.cls(x.realizedPnlCents)}">${balanceUsd(x.realizedPnlCents, true, true)}</td></tr>`)}</tbody></table></div>`
        : html`<div class="empty">No holdings yet.</div>`}</div>
      <div class="card"><h2>Recent orders</h2>${ordersTable(orders, false, false, true)}</div>
      <div class="card"><h2>Deposits &amp; withdrawals</h2>${activity.length
        ? html`<div class="table-wrap"><table><thead><tr><th>Date</th><th>Type</th><th>Reference</th><th class="right">Amount</th><th>Status</th></tr></thead><tbody>${activity.map((x) => html`
            <tr><td class="small muted">${fmt.date(x.createdAt)}</td><td>${x.kind}</td><td class="num small">${x.reference}</td><td class="right num">${balanceUsd(x.amountCents, false, true)}</td><td>${x.status}</td></tr>`)}</tbody></table></div>`
        : html`<div class="empty">No deposits or withdrawals.</div>`}</div>
      <div class="card"><h2>Cash ledger activity</h2>${w.transactions.length
        ? html`<div class="table-wrap"><table><thead><tr><th>Time</th><th>Type</th><th>Details</th><th class="right">Amount</th></tr></thead><tbody>${w.transactions.map((t) => html`
            <tr><td class="small muted">${fmt.date(t.createdAt)}</td><td>${t.kind.replace(/_/g, ' ')}</td><td class="small">${t.memo || ''}</td><td class="right num ${fmt.cls(t.amountCents)}">${fmt.signedUsd(t.amountCents)}</td></tr>`)}</tbody></table></div>`
        : html`<div class="empty">No ledger activity.</div>`}</div>`.s;

    $('[data-preview-back]', main).onclick = async () => {
      state.adminPreviewUserId = null;
      await router();
    };
    const save = async (kind) => {
      try {
        const cash = $('[data-preview-cash]', main);
        const pnl = $('[data-preview-pnl]', main);
        if (kind === 'cash') {
          await api('PATCH', `/admin/users/${userId}/cash`, { cashCents: usdToCents(cash.value, 'available cash'), note: 'Admin dashboard adjustment' });
          toast('Available cash updated');
        } else if (kind === 'pnl') {
          await api('PATCH', `/admin/users/${userId}/pnl`, { pnlCents: usdToCents(pnl.value, 'P&L', true) });
          toast('Manual P&L saved');
        } else {
          await api('PATCH', `/admin/users/${userId}/cash`, {
            cashCents: usdToCents(cash.value, 'available cash'),
            pnlCents: usdToCents(pnl.value, 'P&L', true),
            note: 'Admin dashboard balance adjustment',
          });
          toast('Available cash and Manual P&L updated');
        }
        await load();
      } catch (err) {
        toast(err.message, true);
      }
    };
    $('[data-preview-save-cash]', main).onclick = () => save('cash');
    $('[data-preview-save-pnl]', main).onclick = () => save('pnl');
    $('[data-preview-save-both]', main).onclick = () => save('both');
  };
  await load();
  return {};
}

function ordersTable(orders, withCancel, compact = false, maskBalances = false) {
  if (!orders.length) return html`<div class="empty">No orders yet.</div>`;
  return html`<div class="table-wrap"><table>
    <thead><tr><th>Time</th>${compact ? '' : html`<th>Asset</th>`}<th>Side</th><th>Type</th><th class="right">Qty</th><th class="right">Limit</th><th class="right">Fill price</th><th class="right">Value</th><th class="right">Fee</th><th class="right">P&amp;L</th><th>Status</th>${withCancel ? html`<th></th>` : ''}</tr></thead>
    <tbody>${orders.map((o) => html`<tr>
      <td class="small muted">${compact ? new Date(o.createdAt).toLocaleTimeString() : fmt.date(o.createdAt)}${compact && o.source === 'auto-invest' ? html` <span class="badge">auto</span>` : ''}</td>
      ${compact ? '' : html`<td><a href="${symHash(o.symbol)}">${o.symbol}</a>${o.source === 'auto-invest' ? html` <span class="badge">auto</span>` : ''}</td>`}
      <td class="${o.side === 'buy' ? 'up' : 'down'}">${o.side.toUpperCase()}</td>
      <td>${o.type}</td>
      <td class="right num">${fmt.qty(o.quantity)}</td>
      <td class="right num">${o.limitPrice ? fmt.price(o.limitPrice, o.symbol) : '—'}</td>
      <td class="right num">${o.fillPrice ? fmt.price(o.fillPrice, o.symbol) : '—'}</td>
      <td class="right num">${o.notionalCents != null ? balanceUsd(o.notionalCents, false, maskBalances) : '—'}</td>
      <td class="right num">${o.feeCents != null ? balanceUsd(o.feeCents, false, maskBalances) : '—'}</td>
      <td class="right num ${maskBalances && state.hideBalances ? '' : fmt.cls(o.realizedPnlCents)}">${o.realizedPnlCents != null ? balanceUsd(o.realizedPnlCents, true, maskBalances) : '—'}</td>
      <td>${badge(o.status)}</td>
      ${withCancel ? html`<td>${o.status === 'open' ? html`<button class="small" data-cancel="${o.id}">Cancel</button>` : ''}</td>` : ''}
    </tr>`)}</tbody></table></div>`;
}

views.markets = async (main) => {
  const { instruments } = await api('GET', '/instruments');
  state.instruments = instruments;
  let filter = sessionStorage.getItem('mktFilter') || 'all';
  const classes = ['all', 'crypto', 'forex', 'stocks', 'commodities'];

  const draw = () => {
    const rows = instruments.filter((i) => filter === 'all' || i.assetClass === filter);
    main.innerHTML = html`
      <div class="top"><h1>Markets</h1></div>
      <div class="tabs">${classes.map((c) => html`<button data-f="${c}" class="${c === filter ? 'on' : ''}">${c[0].toUpperCase() + c.slice(1)}</button>`)}</div>
      <div class="card"><div class="table-wrap"><table>
        <thead><tr><th>Instrument</th><th>Class</th><th class="right">Bid</th><th class="right">Ask</th><th class="right">Change (10m)</th><th class="right">Fee</th><th></th></tr></thead>
        <tbody>${rows.map((i) => html`<tr class="clickable" data-go="${symHash(i.symbol)}">
          <td><strong>${i.symbol}</strong> <span class="muted small">${i.name}</span></td>
          <td>${badge(i.assetClass)}</td>
          <td class="right num" data-bid="${i.symbol}">${fmt.price(i.bid, i.symbol)}</td>
          <td class="right num" data-ask="${i.symbol}">${fmt.price(i.ask, i.symbol)}</td>
          <td class="right num ${fmt.cls(i.changePct)}" data-chg="${i.symbol}">${fmt.pct(i.changePct)}</td>
          <td class="right small muted">${i.feeBps ? (i.feeBps / 100).toFixed(2) + '%' : 'Spread only'}</td>
          <td class="right"><button class="small primary">Trade</button></td></tr>`)}</tbody>
      </table></div></div>`.s;
    $$('[data-f]', main).forEach((b) => (b.onclick = () => { filter = b.dataset.f; sessionStorage.setItem('mktFilter', filter); draw(); }));
    $$('[data-go]', main).forEach((tr) => (tr.onclick = () => (location.hash = tr.dataset.go)));
  };
  draw();

  return {
    onTick(quotes) {
      for (const q of quotes) {
        const bid = main.querySelector(`[data-bid="${CSS.escape(q.symbol)}"]`);
        if (!bid) continue;
        const prev = parseFloat(bid.textContent.replace(/,/g, ''));
        bid.textContent = fmt.price(q.bid, q.symbol);
        main.querySelector(`[data-ask="${CSS.escape(q.symbol)}"]`).textContent = fmt.price(q.ask, q.symbol);
        bid.className = 'right num ' + (q.bid > prev ? 'up' : q.bid < prev ? 'down' : '');
      }
    },
  };
};

// ---------- chart ----------
function drawChart(canvas, points, symbol) {
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  if (canvas.width !== w * dpr) { canvas.width = w * dpr; canvas.height = h * dpr; }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  if (points.length < 2) return;

  const padR = 78, padT = 10, padB = 22;
  const ps = points.map((p) => p.p);
  let min = Math.min(...ps), max = Math.max(...ps);
  const pad = (max - min) * 0.08 || max * 0.001;
  min -= pad; max += pad;
  const x = (i) => (i / (points.length - 1)) * (w - padR);
  const y = (p) => padT + (1 - (p - min) / (max - min)) * (h - padT - padB);
  const up = ps[ps.length - 1] >= ps[0];
  const color = up ? '#22c55e' : '#ef4444';

  // grid + labels
  ctx.font = '11px ui-monospace, Menlo, monospace';
  ctx.fillStyle = '#8b9bb0';
  ctx.strokeStyle = '#1c2633';
  ctx.lineWidth = 1;
  for (let i = 0; i <= 4; i++) {
    const v = min + ((max - min) * i) / 4;
    const yy = Math.round(y(v)) + 0.5;
    ctx.beginPath(); ctx.moveTo(0, yy); ctx.lineTo(w - padR, yy); ctx.stroke();
    ctx.fillText(fmt.price(v, symbol), w - padR + 8, yy + 4);
  }
  const t0 = new Date(points[0].t), t1 = new Date(points[points.length - 1].t);
  ctx.fillText(t0.toLocaleTimeString(), 0, h - 6);
  const lbl = t1.toLocaleTimeString();
  ctx.fillText(lbl, w - padR - ctx.measureText(lbl).width, h - 6);

  // area
  const grad = ctx.createLinearGradient(0, padT, 0, h - padB);
  grad.addColorStop(0, up ? 'rgba(34,197,94,.25)' : 'rgba(239,68,68,.25)');
  grad.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.beginPath();
  points.forEach((p, i) => (i ? ctx.lineTo(x(i), y(p.p)) : ctx.moveTo(x(i), y(p.p))));
  ctx.lineTo(x(points.length - 1), h - padB); ctx.lineTo(0, h - padB); ctx.closePath();
  ctx.fillStyle = grad; ctx.fill();

  // line
  ctx.beginPath();
  points.forEach((p, i) => (i ? ctx.lineTo(x(i), y(p.p)) : ctx.moveTo(x(i), y(p.p))));
  ctx.strokeStyle = color; ctx.lineWidth = 1.6; ctx.stroke();

  // last price tag
  const last = ps[ps.length - 1];
  const ly = y(last);
  ctx.setLineDash([3, 3]); ctx.strokeStyle = color;
  ctx.beginPath(); ctx.moveTo(0, ly); ctx.lineTo(w - padR, ly); ctx.stroke(); ctx.setLineDash([]);
  ctx.fillStyle = color; ctx.fillRect(w - padR + 2, ly - 9, padR - 4, 18);
  ctx.fillStyle = '#04120a'; ctx.fillText(fmt.price(last, symbol), w - padR + 8, ly + 4);
}

views.trade = async (main, symbol) => {
  if (!state.instruments.length) state.instruments = (await api('GET', '/instruments')).instruments;
  const inst = state.instruments.find((i) => i.symbol === symbol);
  if (!inst) { main.innerHTML = html`<div class="card empty">Unknown instrument. <a href="#/markets">Back to markets</a></div>`.s; return {}; }

  const [{ history, quote }, portfolio, { orders }] = await Promise.all([
    api('GET', `/instruments/${encodeURIComponent(symbol)}/history`),
    api('GET', '/portfolio'),
    api('GET', '/orders?limit=200'),
  ]);
  const points = history.slice();
  let q = quote;
  let pf = portfolio;
  let symOrders = orders.filter((o) => o.symbol === symbol);
  const ticket = { side: 'buy', type: 'market', mode: 'amount' };
  const step = 10 ** -inst.qtyDecimals;

  main.innerHTML = html`
    <div class="top">
      <div><a href="#/markets" class="small">← Markets</a><h1>${inst.symbol} <span class="muted small">${inst.name}</span> ${badge(inst.assetClass)}</h1></div>
      <div class="spacer"></div>
      <div class="right"><div class="price-big num" id="px"></div><div class="small muted num" id="spread"></div></div>
    </div>
    <div class="grid trade">
      <div class="stack">
        <div class="card"><div class="chart-wrap"><canvas class="chart" id="chart"></canvas></div></div>
        <div class="card"><h2>Your ${inst.symbol} orders</h2><div id="symOrders"></div></div>
      </div>
      <div class="stack">
        <form class="card" id="ticket">
          <div class="seg" id="side"><button type="button" data-v="buy">Buy</button><button type="button" data-v="sell">Sell</button></div>
          <div class="field"><label>Order type</label>
            <div class="seg" id="type"><button type="button" data-v="market">Market</button><button type="button" data-v="limit">Limit</button></div></div>
          <div class="field" id="modeField"><label>Enter by</label>
            <div class="seg" id="mode"><button type="button" data-v="amount">USD amount</button><button type="button" data-v="quantity">Quantity</button></div></div>
          <div class="field" id="limitField" hidden><label>Limit price (USD)</label><input name="limitPrice" type="number" step="any" min="0" inputmode="decimal"></div>
          <div class="field"><label id="valLabel"></label><input name="value" type="number" step="any" min="0" required inputmode="decimal" placeholder="0.00"></div>
          <div class="row wrap small" id="quick"></div>
          <div class="field summary" id="est"></div>
          <div class="field"><button type="submit" class="block" id="submit"></button></div>
        </form>
        <div class="card" id="posCard"></div>
      </div>
    </div>`.s;

  const form = $('#ticket', main);
  const canvas = $('#chart', main);

  const position = () => pf.positions.find((p) => p.symbol === symbol);
  const availableQty = () => { const p = position(); return p ? p.quantity - p.heldQuantity : 0; };

  function setSeg(id, value) { $$(`#${id} button`, main).forEach((b) => b.classList.toggle('on', b.dataset.v === value)); }

  function estimate() {
    const val = parseFloat(form.value.value) || 0;
    const price = ticket.type === 'limit' ? parseFloat(form.limitPrice.value) || 0 : ticket.side === 'buy' ? q.ask : q.bid;
    let qty, notional;
    if (ticket.mode === 'amount' && ticket.type === 'market') {
      notional = val; qty = price ? val / (price * (ticket.side === 'buy' ? 1 + inst.feeBps / 1e4 : 1)) : 0;
      qty = Math.floor(qty / step) * step; notional = qty * price;
    } else { qty = val; notional = qty * price; }
    const fee = (notional * inst.feeBps * (pf.tier?.feeMultiplier ?? 1)) / 1e4;
    return { qty, notional, fee, price };
  }

  function renderTicket() {
    setSeg('side', ticket.side); setSeg('type', ticket.type); setSeg('mode', ticket.mode);
    $('#side [data-v=buy]', main).classList.toggle('buy-on', ticket.side === 'buy');
    $('#side [data-v=sell]', main).classList.toggle('sell-on', ticket.side === 'sell');
    $('#limitField', main).hidden = ticket.type !== 'limit';
    $('#modeField', main).hidden = ticket.type !== 'market';
    const byAmount = ticket.mode === 'amount' && ticket.type === 'market';
    $('#valLabel', main).textContent = byAmount ? 'Amount (USD)' : `Quantity (step ${step})`;
    form.value.step = byAmount ? '0.01' : String(step);
    const btn = $('#submit', main);
    btn.className = 'block ' + ticket.side;
    btn.textContent = `${ticket.side === 'buy' ? 'Buy' : 'Sell'} ${inst.symbol}`;

    const quick = $('#quick', main);
    if (ticket.side === 'buy' && byAmount) {
      quick.innerHTML = html`${[50, 100, 500, 1000].map((a) => html`<button type="button" class="small" data-q="${a}">$${a}</button>`)}<span class="spacer"></span><span class="muted">Avail ${fmt.usd(pf.cashCents)}</span>`.s;
    } else if (ticket.side === 'sell') {
      quick.innerHTML = html`${[25, 50, 100].map((p) => html`<button type="button" class="small" data-pct="${p}">${p}%</button>`)}<span class="spacer"></span><span class="muted">Avail ${fmt.qty(availableQty())}</span>`.s;
    } else quick.innerHTML = html`<span class="muted">Avail ${fmt.usd(pf.cashCents)}</span>`.s;
    $$('[data-q]', quick).forEach((b) => (b.onclick = () => { form.value.value = b.dataset.q; updateEst(); }));
    $$('[data-pct]', quick).forEach((b) => (b.onclick = () => {
      const qty = Math.floor((availableQty() * b.dataset.pct) / 100 / step) * step;
      if (ticket.type === 'market') ticket.mode = 'quantity';
      form.value.value = +qty.toFixed(inst.qtyDecimals);
      renderTicket();
    }));
    updateEst();
  }

  function updateEst() {
    const e = estimate();
    const total = ticket.side === 'buy' ? e.notional + e.fee : e.notional - e.fee;
    $('#est', main).innerHTML = html`
      <div><span class="muted">${ticket.type === 'limit' ? 'Limit price' : 'Est. price'}</span><span class="num">${fmt.price(e.price, symbol)}</span></div>
      <div><span class="muted">Quantity</span><span class="num">${fmt.qty(+e.qty.toFixed(8))}</span></div>
      <div><span class="muted">Commission${pf.tier?.feeDiscountPct ? ` (${pf.tier.feeDiscountPct}% off)` : ''}</span><span class="num">${inst.feeBps && e.fee ? usdFmt.format(e.fee) : 'None (spread)'}</span></div>
      <div><strong>${ticket.side === 'buy' ? 'Est. cost' : 'Est. proceeds'}</strong><strong class="num">${usdFmt.format(total)}</strong></div>`.s;
  }

  function renderPos() {
    const p = position();
    $('#posCard', main).innerHTML = p && p.quantity > 0
      ? html`<h2>Your position</h2><div class="summary">
          <div><span class="muted">Quantity</span><span class="num">${fmt.qty(p.quantity)}</span></div>
          <div><span class="muted">Avg price</span><span class="num">${fmt.price(p.avgPrice, symbol)}</span></div>
          <div><span class="muted">Value</span><span class="num">${fmt.usd(p.marketValueCents)}</span></div>
          <div><span class="muted">Unrealised P&amp;L</span><span class="num ${fmt.cls(p.unrealizedPnlCents)}">${fmt.signedUsd(p.unrealizedPnlCents)}</span></div></div>`.s
      : html`<h2>Your position</h2><div class="muted small">You don't hold ${inst.symbol} yet.</div>`.s;
  }

  function renderOrders() {
    $('#symOrders', main).innerHTML = ordersTable(symOrders.slice(0, 15), true, true).s;
    $$('[data-cancel]', main).forEach((b) => (b.onclick = async () => {
      try { await api('DELETE', `/orders/${b.dataset.cancel}`); toast('Order cancelled'); await refresh(); } catch (err) { toast(err.message, true); }
    }));
  }

  function renderPrice() {
    $('#px', main).textContent = fmt.price(q.mid, symbol);
    $('#spread', main).textContent = `Bid ${fmt.price(q.bid, symbol)} · Ask ${fmt.price(q.ask, symbol)}`;
  }

  async function refresh() {
    const [p, o] = await Promise.all([api('GET', '/portfolio'), api('GET', '/orders?limit=200')]);
    pf = p; symOrders = o.orders.filter((x) => x.symbol === symbol);
    renderPos(); renderOrders(); renderTicket();
  }

  $$('#side button', main).forEach((b) => (b.onclick = () => { ticket.side = b.dataset.v; form.value.value = ''; renderTicket(); }));
  $$('#type button', main).forEach((b) => (b.onclick = () => {
    ticket.type = b.dataset.v;
    if (ticket.type === 'limit') { ticket.mode = 'quantity'; form.limitPrice.value = +q.mid.toPrecision(6); }
    renderTicket();
  }));
  $$('#mode button', main).forEach((b) => (b.onclick = () => { ticket.mode = b.dataset.v; form.value.value = ''; renderTicket(); }));
  form.addEventListener('input', updateEst);

  onSubmit(form, async (data) => {
    const body = { symbol, side: ticket.side, type: ticket.type, clientOrderId: uid() };
    if (ticket.type === 'limit') body.limitPrice = data.limitPrice;
    if (ticket.type === 'market' && ticket.mode === 'amount') body.amount = data.value; else body.quantity = data.value;
    const { order } = await api('POST', '/orders', body);
    toast(order.status === 'filled'
      ? `${order.side === 'buy' ? 'Bought' : 'Sold'} ${fmt.qty(order.quantity)} ${symbol} at ${fmt.price(order.fillPrice, symbol)}`
      : `Limit order placed (${fmt.qty(order.quantity)} @ ${fmt.price(order.limitPrice, symbol)})`);
    form.value.value = '';
    await refresh();
  });

  renderPrice(); renderTicket(); renderPos(); renderOrders();
  drawChart(canvas, points, symbol);
  const onResize = () => drawChart(canvas, points, symbol);
  window.addEventListener('resize', onResize);

  let ticks = 0;
  return {
    onTick(quotes) {
      const nq = quotes.find((x) => x.symbol === symbol);
      if (!nq) return;
      q = nq;
      points.push({ t: q.ts, p: q.mid });
      if (points.length > 600) points.shift();
      renderPrice(); drawChart(canvas, points, symbol);
      if (ticket.type === 'market') updateEst();
      if (++ticks % 5 === 0) refresh().catch(() => {}); // pick up limit fills
    },
    unmount: () => window.removeEventListener('resize', onResize),
  };
};

views.orders = async (main) => {
  let status = '';
  const load = async () => {
    const { orders } = await api('GET', `/orders?limit=300${status ? '&status=' + status : ''}`);
    main.innerHTML = html`
      <div class="top"><h1>Orders</h1></div>
      <div class="tabs">${['', 'open', 'filled', 'cancelled', 'rejected'].map((s) => html`<button data-s="${s}" class="${s === status ? 'on' : ''}">${s || 'All'}</button>`)}</div>
      <div class="card">${ordersTable(orders, true)}</div>`.s;
    $$('[data-s]', main).forEach((b) => (b.onclick = () => { status = b.dataset.s; load(); }));
    $$('[data-cancel]', main).forEach((b) => (b.onclick = async () => {
      try { await api('DELETE', `/orders/${b.dataset.cancel}`); toast('Order cancelled'); load(); } catch (err) { toast(err.message, true); }
    }));
  };
  await load();
  return {};
};

// ---------- Wallet: deposits, withdrawals, payout accounts ----------
const walletUi = { tab: 'deposit', method: 'card', payoutType: 'bank_transfer', payoutCountry: 'US', depCountry: 'US', openDeposit: null };
const METHOD_ICONS = {
  bank_transfer: '<path d="M3 10h18M5 10v8m4-8v8m6-8v8m4-8v8M3 20h18M12 3l9 5H3z"/>',
  bank_ng: '<path d="M3 10h18M5 10v8m4-8v8m6-8v8m4-8v8M3 20h18M12 3l9 5H3z"/>',
  card: '<rect x="2" y="5" width="20" height="14" rx="2"/><path d="M2 10h20M6 15h4"/>',
  crypto_usdt: '<circle cx="12" cy="12" r="9"/><path d="M8 8h8M12 8v9M8.5 11.5c2 .8 5 .8 7 0"/>',
  crypto_wallet: '<rect x="3" y="6" width="18" height="13" rx="2"/><path d="M3 10h18M16 14.5h2"/><path d="M6 6l9-3 1 3"/>',
  wire_usd: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.5 2.5 3.5 5.5 3.5 9s-1 6.5-3.5 9c-2.5-2.5-3.5-5.5-3.5-9s1-6.5 3.5-9z"/>',
};
const methodIcon = (id) => raw(`<svg class="pm-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${METHOD_ICONS[id] || ''}</svg>`);
const feeText = (f, kind) => {
  const parts = [];
  if (f.feeBps) parts.push(`${f.feeBps / 100}%`);
  if (f.networkFeeCents) parts.push('network fee ' + Object.entries(f.networkFeeCents).map(([n, c]) => `${fmt.usd(c)} ${n}`).join(' / '));
  else if (f.feeFixedCents) parts.push(fmt.usd(f.feeFixedCents));
  return parts.length ? parts.join(' + ') : (kind === 'deposit' ? 'Free' : 'No fee');
};
const calcFee = (f, cents, network) => Math.ceil((cents * (f.feeBps || 0)) / 10_000) + (f.networkFeeCents && network ? f.networkFeeCents[network] : f.feeFixedCents || 0);

function depositStatus(d) {
  if (d.status === 'succeeded') return ['completed', 'Completed'];
  if (d.status === 'failed') return d.reviewNote === 'Cancelled by you' ? ['cancelled', 'Cancelled'] : ['failed', 'Failed'];
  return ['pending', 'Deposit processing'];
}
function withdrawalStatus(w) {
  return { pending: ['pending', 'Withdrawal processing'], completed: ['completed', 'Paid out'], rejected: ['rejected', 'Rejected'], cancelled: ['cancelled', 'Cancelled'] }[w.status] || [w.status, w.status];
}
const statusBadge = ([cls, label]) => html`<span class="badge ${cls}">${label}</span>`;

function instructionsBlock(d, methodName) {
  return html`<div class="dep-open" data-open-dep="${d.id}">
    <div class="row"><strong>${methodName}</strong> · <span class="num">${fmt.usd(d.amountCents)}</span><span class="spacer"></span>${statusBadge(depositStatus(d))}</div>
    ${d.fromBank ? html`<div class="small muted">Sending from ${d.fromBank} (${COUNTRY_SHORT[d.fromCountry] || d.fromCountry})</div>` : ''}
    <p class="small muted">${d.sentAt ? 'Thanks. We are checking for your payment and will credit your account as soon as it is confirmed.' : 'Send exactly this amount using the details below. Always include the reference so we can match your payment.'}</p>
    <div class="kv">${d.instructions.map(([k, val]) => html`<div><span class="muted">${k}</span><span class="num">${val}</span>${k === 'Important' ? '' : html`<button type="button" class="small" data-copy="${val}">Copy</button>`}</div>`)}</div>
    <p class="small warn-text">Demo mode: these are not real payment details. Do not send real money.</p>
    <div class="row">${d.sentAt ? '' : html`<button class="primary small" data-sent="${d.id}">I've sent the payment</button>`}<button class="small" data-cancel-dep="${d.id}">Cancel deposit</button></div>
  </div>`;
}

const COUNTRY_SHORT = { US: 'United States', GB: 'United Kingdom', AU: 'Australia' };
const OTHER_BANK = '__other';
const bankOptions = (list) => html`<option value="" disabled selected>Select your bank</option>${list.map((b) => html`<option value="${b}">${b}</option>`)}<option value="${OTHER_BANK}">My bank isn't listed</option>`;
// A dropdown of the country's banks, plus a text box that appears for a bank that isn't listed.
function bankPicker(label, list) {
  return html`<div class="field"><label>${label}</label><select name="bankName" required data-bank-select>${bankOptions(list)}</select>
    <input name="otherBank" class="hidden" maxlength="80" autocomplete="off" placeholder="Type your bank's name" data-other-bank></div>`;
}
function wireBankPicker(root) {
  const sel = $('[data-bank-select]', root);
  const other = $('[data-other-bank]', root);
  if (!sel || !other) return;
  sel.onchange = () => {
    const show = sel.value === OTHER_BANK;
    other.classList.toggle('hidden', !show);
    other.required = show;
    if (show) other.focus();
  };
}
// Turns the picker's two fields into one bank name before sending.
function takeBankName(d) {
  if (d.bankName === OTHER_BANK) d.bankName = (d.otherBank || '').trim();
  delete d.otherBank;
  return d;
}
function payoutFields(type, banks) {
  if (type === 'bank_transfer') {
    const c = walletUi.payoutCountry;
    const common = html`
      ${bankPicker(`Bank in ${COUNTRY_SHORT[c]}`, banks[c] || [])}
      <div class="field"><label>Account holder name</label><input name="accountName" required minlength="3" maxlength="80" value="${state.user.name}"><div class="small muted">Must be an account in your own name.</div></div>`;
    const country = html`<input type="hidden" name="country" value="${c}">
      <div class="field"><label>Bank country</label><div class="seg">${Object.entries(COUNTRY_SHORT).map(([k, label]) => html`<button type="button" data-pcountry="${k}" class="${c === k ? 'on' : ''}">${label}</button>`)}</div></div>`;
    if (c === 'GB') return html`${country}${common}
      <div class="grid cols-2 tight"><div class="field"><label>Sort code</label><input name="sortCode" inputmode="numeric" required maxlength="8" placeholder="20-00-00"></div>
      <div class="field"><label>Account number (8 digits)</label><input name="accountNumber" inputmode="numeric" required maxlength="8" placeholder="12345678"></div></div>`;
    if (c === 'AU') return html`${country}${common}
      <div class="grid cols-2 tight"><div class="field"><label>BSB</label><input name="bsb" inputmode="numeric" required maxlength="7" placeholder="062-000"></div>
      <div class="field"><label>Account number</label><input name="accountNumber" inputmode="numeric" required maxlength="9" placeholder="12345678"></div></div>`;
    return html`${country}${common}
      <div class="grid cols-2 tight"><div class="field"><label>Routing number (ABA, 9 digits)</label><input name="routingNumber" inputmode="numeric" required maxlength="9" placeholder="021000021"></div>
      <div class="field"><label>Account number</label><input name="accountNumber" inputmode="numeric" required maxlength="17" placeholder="Up to 17 digits"></div></div>
      <div class="field"><label>Account type</label><select name="accountType"><option value="checking">Checking</option><option value="savings">Savings</option></select></div>`;
  }
  if (type === 'crypto_usdt') return html`
    <div class="field"><label>Network</label><select name="network"><option value="TRC20">TRON (TRC20) — lower fee</option><option value="ERC20">Ethereum (ERC20)</option></select></div>
    <div class="field"><label>USDT wallet address</label><input name="address" required spellcheck="false" autocomplete="off" placeholder="T… or 0x…"><div class="small muted">Double-check the address and network. Crypto sent to a wrong address cannot be recovered.</div></div>`;
  return html`
    <div class="field"><label>Beneficiary name</label><input name="beneficiaryName" required minlength="3" maxlength="80" value="${state.user.name}"></div>
    <div class="field"><label>Bank name</label><input name="bankName" required maxlength="80"></div>
    <div class="grid cols-2 tight"><div class="field"><label>SWIFT / BIC</label><input name="swift" required maxlength="11" placeholder="e.g. BARCGB22"></div>
    <div class="field"><label>Bank country</label><input name="country" required maxlength="56"></div></div>
    <div class="field"><label>Account number or IBAN</label><input name="accountNumber" required maxlength="40"></div>`;
}


// ---------- Browser crypto wallet (MetaMask, Trust Wallet in-app browser, Coinbase Wallet) ----------
const ethWallet = () => window.ethereum || null;
const shortAddr = (a) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const utf8ToHex = (str) => '0x' + Array.from(new TextEncoder().encode(str), (b) => b.toString(16).padStart(2, '0')).join('');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function walletError(err) {
  if (err && err.code === 4001) return new Error('You cancelled the request in your wallet');
  if (err && err.code === -32002) return new Error('Your wallet already has a request open. Check the wallet window.');
  return new Error((err && (err.shortMessage || err.message)) || 'Wallet request failed');
}
async function walletRequest(method, params) {
  const w = ethWallet();
  if (!w) throw new Error('No crypto wallet found in this browser. Install MetaMask, or open this page in Trust Wallet or MetaMask on your phone.');
  try { return await w.request({ method, params }); } catch (err) { throw walletError(err); }
}
async function ensureChain(cfg) {
  const current = String(await walletRequest('eth_chainId')).toLowerCase();
  if (current === cfg.chainIdHex) return;
  try {
    await ethWallet().request({ method: 'wallet_switchEthereumChain', params: [{ chainId: cfg.chainIdHex }] });
  } catch (err) {
    if (err && (err.code === 4902 || err.code === -32603)) {
      await walletRequest('wallet_addEthereumChain', [{ chainId: cfg.chainIdHex, chainName: cfg.chainName, nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: [cfg.rpcUrl], blockExplorerUrls: [cfg.explorerUrl] }]);
    } else throw walletError(err);
  }
}
function erc20TransferData(to, units) {
  return '0xa9059cbb' + to.slice(2).toLowerCase().padStart(64, '0') + units.toString(16).padStart(64, '0');
}
function unitsFromDollars(amount, decimals) {
  const cents = BigInt(Math.round(Number(amount) * 100));
  return decimals >= 2 ? cents * 10n ** BigInt(decimals - 2) : cents / 10n ** BigInt(2 - decimals);
}
const transferStatus = (t) => t.status === 'pending' && t.depositId
  ? ['pending', 'Deposit processing']
  : ({ pending: ['pending', 'Confirming'], credited: ['completed', 'Credited'], unmatched: ['pending', 'Needs review'], ignored: ['cancelled', 'Not credited'] })[t.status] || [t.status, t.status];

function cryptoPanel(w, cfg) {
  const linked = w.cryptoWallets;
  const t = cfg.token.symbol;
  const recent = w.cryptoTransfers.slice(0, 8);
  return html`
    ${cfg.testnet ? html`<div class="card notice"><strong>Test network: ${cfg.chainName}.</strong> Use free test ${t}, which has no real value. Get it from
      <a href="https://faucet.circle.com" target="_blank" rel="noopener noreferrer">faucet.circle.com</a> (pick ${cfg.chainName}). Your wallet also needs a little free test ETH to pay network fees, from the faucets listed at
      <a href="https://docs.base.org/chain/network-faucets" target="_blank" rel="noopener noreferrer">docs.base.org</a>.</div>` : ''}
    <div class="grid cols-2">
      <div class="card">
        <h2>Your wallet</h2>
        ${linked.length
          ? html`<div class="stack-tight">${linked.map((x) => html`<div class="pm-row">${methodIcon('crypto_wallet')}<span><span class="num">${shortAddr(x.address)}</span><span class="small muted block">Linked ${fmt.date(x.createdAt)} · ${cfg.chainName}</span></span><span class="spacer"></span><button class="small" data-unlink="${x.id}">Unlink</button></div>`)}</div>
             <button class="link small" data-connect>+ Link another wallet</button>`
          : html`<p class="muted">Link your wallet once. You'll sign a short message to prove it's yours. Signing is free and moves no money.</p>
             <button class="primary" data-connect>Connect wallet</button>
             ${ethWallet() ? '' : html`<p class="small warn-text">No wallet found in this browser. On a computer, install MetaMask. On a phone, open this page inside the Trust Wallet or MetaMask app's browser.</p>`}`}
      </div>
      ${linked.length ? html`<form class="card" id="cryptoForm">
        <h2>Deposit ${t}</h2>
        <div class="field"><label>Amount (${t})</label><input name="amount" type="number" min="1" step="0.01" required placeholder="e.g. 20"></div>
        <div class="row wrap small field">${[10, 20, 50, 100].map((a) => html`<button type="button" class="small" data-cdep="${a}">${a} ${t}</button>`)}</div>
        <div class="summary field">
          <div><span class="muted">You send</span><span class="num" id="cSend">0 ${t}</span></div>
          <div><span class="muted">Pending credit</span><strong class="num" id="cCredit">$0.00</strong></div>
          <div><span class="muted">Vision Trade fee</span><span>None</span></div>
          <div><span class="muted">Network fee</span><span>A few cents in ETH, paid by your wallet</span></div>
          <div><span class="muted">Processing</span><span>Network confirmation, then admin review</span></div>
        </div>
        <div class="field"><button class="primary" type="submit">Deposit from my wallet</button></div>
        <details class="small"><summary>Or send it yourself</summary>
          <p class="muted">From your <strong>linked wallet only</strong>, send ${t} on <strong>${cfg.chainName}</strong> to this address. We'll find it automatically.</p>
          <div class="kv"><div><span class="muted">Deposit address</span><span class="num">${cfg.depositAddress}</span><button type="button" class="small" data-copy="${cfg.depositAddress}">Copy</button></div>
          <div><span class="muted">Token</span><span class="num">${t} · ${shortAddr(cfg.token.address)}</span></div></div>
          <p class="warn-text">Send only ${t} on ${cfg.chainName}. Other coins or networks will be lost.</p>
        </details>
      </form>` : html`<div class="card"><h2>How it works</h2><div class="small muted stack">
          <div>1. Connect and link your wallet (one-off).</div>
          <div>2. Choose an amount. Your wallet asks you to approve sending ${t} to Vision Trade.</div>
          <div>3. After ${cfg.confirmations} network confirmations, an admin reviews the deposit before it is added to your balance (1 ${t} = $1).</div>
          <div>Withdrawals go back to your linked wallet only.</div></div></div>`}
    </div>
    ${recent.length ? html`<div class="card"><h2>Recent wallet deposits</h2><div class="table-wrap"><table><thead><tr><th>Time</th><th>From</th><th class="right">Amount</th><th>Status</th><th></th></tr></thead><tbody>${recent.map((x) => html`
      <tr><td class="small muted">${fmt.date(x.createdAt)}</td><td class="num small">${shortAddr(x.from)}</td><td class="right num">${fmt.usd(x.amountCents)}</td><td>${statusBadge(transferStatus(x))}</td>
      <td class="right"><a class="small" href="${x.explorer}" target="_blank" rel="noopener noreferrer">View on explorer</a></td></tr>`)}</tbody></table></div></div>` : ''}`;
}

views.wallet = async (main) => {
  const load = async () => {
    const w = await api('GET', '/wallet');
    const M = Object.fromEntries(w.methods.map((m) => [m.id, m]));
    const pendingDeps = w.deposits.filter((d) => d.status === 'pending');
    const openDeps = pendingDeps.filter((d) => d.method !== 'card');
    const pendingDepCents = pendingDeps.reduce((t, d) => t + d.amountCents, 0);
    const tab = walletUi.tab;
    const sel = M[walletUi.method] || M.card;
    const withdrawable = w.methods.filter((m) => m.withdraw.enabled);
    const history = [
      ...w.deposits.map((d) => ({ kind: 'Deposit', at: d.createdAt, x: d, st: depositStatus(d), sign: 1 })),
      ...w.withdrawals.map((x) => ({ kind: 'Withdrawal', at: x.createdAt, x, st: withdrawalStatus(x), sign: -1 })),
    ].sort((a, b) => (a.at < b.at ? 1 : -1));

    const depositTab = html`
      ${openDeps.length ? html`<div class="card"><h2>Open deposits</h2><div class="stack">${openDeps.map((d) => instructionsBlock(d, M[d.method]?.name || d.method))}</div></div>` : ''}
      <div class="card">
        <h2>Choose how to deposit</h2>
        <div class="pm-grid">${w.methods.filter((m) => m.deposit.enabled).map((m) => html`
          <button type="button" class="pm-card ${m.id === sel.id ? 'on' : ''}" data-method="${m.id}">${methodIcon(m.id)}<span class="pm-name">${m.name}</span>
            <span class="small muted">${m.deposit.eta}</span><span class="small">Fee: ${feeText(m.deposit, 'deposit')}</span></button>`)}</div>
      </div>
      ${sel.id === 'crypto_wallet' ? cryptoPanel(w, w.crypto) : html`<form class="card" id="depForm">
        <h2>Deposit by ${sel.short.toLowerCase()}</h2>
        <p class="small muted">${sel.blurb}${sel.deposit.note ? ' ' + sel.deposit.note : ''}</p>
        <div class="grid cols-2">
          <div>
            <div class="field"><label>Amount (USD)</label><input name="amount" type="number" min="${sel.deposit.minCents / 100}" max="${sel.deposit.maxCents / 100}" step="0.01" required placeholder="${'Min $' + sel.deposit.minCents / 100}"></div>
            <div class="row wrap small field">${[100, 500, 1000, 5000].filter((a) => a * 100 >= sel.deposit.minCents).map((a) => html`<button type="button" class="small" data-dep="${a}">$${a.toLocaleString()}</button>`)}</div>
            ${sel.countries ? html`<input type="hidden" name="country" value="${walletUi.depCountry}">
              <div class="field"><label>Your bank is in</label><div class="seg">${sel.countries.map((k) => html`<button type="button" data-dcountry="${k}" class="${walletUi.depCountry === k ? 'on' : ''}">${COUNTRY_SHORT[k]}</button>`)}</div>
              <div class="small muted">Pounds and Australian dollars are converted to US dollars when they arrive.</div></div>
              <div data-dep-bank>${bankPicker('Which bank are you sending from?', w.banks[walletUi.depCountry] || [])}</div>` : ''}
            ${sel.networks ? html`<div class="field"><label>Network</label><select name="network">${sel.networks.map((n) => html`<option value="${n}">${n === 'TRC20' ? 'TRON (TRC20)' : 'Ethereum (ERC20)'}</option>`)}</select></div>` : ''}
          </div>
          <div class="summary" id="depSummary"></div>
        </div>
        <div class="field"><button class="primary" type="submit">${sel.deposit.mode === 'instant' ? 'Pay with card' : 'Get payment details'}</button></div>
        ${sel.id === 'card' ? html`<p class="small muted">Demo mode: no card details are taken. With a live provider you would complete payment on its secure page.</p>` : ''}
      </form>`}`;

    const withdrawTab = w.payoutMethods.length
      ? html`<div class="grid cols-2">
        <form class="card" id="wdForm">
          <h2>Withdraw</h2>
          <div class="field"><label>Pay to</label><div class="stack-tight">${w.payoutMethods.map((p, i) => html`
            <label class="pm-radio"><input type="radio" name="payoutMethodId" value="${p.id}" ${i === 0 ? 'checked' : ''} class="chk">${methodIcon(p.type)}<span>${p.label}<span class="small muted block">${M[p.type]?.name} · ${M[p.type]?.withdraw.eta}</span></span></label>`)}</div>
            <button type="button" class="link small" data-goto-tab="accounts">+ Add another payout account</button></div>
          <div class="field"><label>Amount (USD)</label><div class="row"><input name="amount" type="${state.hideBalances ? 'password' : 'number'}" min="1" step="0.01" required><button type="button" class="small" id="wdMax">Max</button></div>
            <div class="small muted">Available: ${fmt.usd(w.balances.cashCents)}</div></div>
          <div class="summary field" id="wdSummary"></div>
          <div class="field"><button class="primary" type="submit">Request withdrawal</button></div>
        </form>
        <div class="card"><h2>How withdrawals work</h2><div class="small muted stack">
          <div>1. You request a withdrawal. The amount moves to <strong>On hold</strong> straight away.</div>
          <div>2. Your request stays in processing until our team reviews it. Higher tiers are reviewed first.</div>
          <div>3. Once approved, we pay out to your account. Any fee is taken from the amount, so you see exactly what you will receive before you confirm.</div>
          <div>You can cancel while a request is under review. Limit: ${fmt.usd(w.dailyWithdrawalCents)} per 24 hours. Cards are deposit-only.</div></div></div>
      </div>`
      : html`<div class="card empty-state"><h2>Add a payout account first</h2><p class="muted">Withdrawals are paid to a bank account, USDT wallet or by international wire in your name.</p><button class="primary" data-goto-tab="accounts">Add payout account</button></div>`;

    const accountsTab = html`<div class="grid cols-2">
      <div class="card"><h2>Your payout accounts</h2>${
        w.payoutMethods.length
          ? html`<div class="stack-tight">${w.payoutMethods.map((p) => html`<div class="pm-row">${methodIcon(p.type)}<span>${p.label}<span class="small muted block">${M[p.type]?.name} · added ${fmt.date(p.createdAt)}</span></span><span class="spacer"></span><button class="small" data-del-pm="${p.id}">Remove</button></div>`)}</div>`
          : html`<div class="empty">No payout accounts yet.</div>`
      }</div>
      <form class="card" id="pmForm">
        <h2>Add a payout account</h2>
        <div class="field"><div class="seg">${withdrawable.filter((m) => m.id !== 'crypto_wallet').map((m) => html`<button type="button" data-ptype="${m.id}" class="${walletUi.payoutType === m.id ? 'on' : ''}">${m.short}</button>`)}</div></div>
        ${payoutFields(walletUi.payoutType, w.banks)}
        <div class="field"><button class="primary" type="submit">Save account</button></div>
        <p class="small muted">For your security, withdrawals only go to accounts you save here, and new accounts get an extra check.</p>
      </form></div>`;

    const historyTab = html`
      <div class="card"><h2>Deposits &amp; withdrawals</h2>${
        history.length
          ? html`<div class="table-wrap"><table><thead><tr><th>Date</th><th>Type</th><th>Method</th><th>Reference</th><th class="right">Amount</th><th class="right">Fee</th><th>Status</th><th></th></tr></thead><tbody>${history.map(({ kind, x, st, sign }) => html`
              <tr><td class="small muted">${fmt.date(x.createdAt)}</td><td>${kind}</td><td>${M[x.method]?.short || x.method}${x.destination ? html`<div class="small muted">${x.destination}</div>` : ''}</td>
                <td class="num small">${x.reference}</td><td class="right num ${sign > 0 ? 'up' : ''}">${sign > 0 ? '+' : '−'}${fmt.usd(x.amountCents)}</td>
                <td class="right num small">${x.feeCents ? fmt.usd(x.feeCents) : '—'}</td><td>${statusBadge(st)}${x.reviewNote && x.reviewNote !== 'Cancelled by you' ? html`<div class="small muted">${x.reviewNote}</div>` : ''}</td>
                <td class="right">${kind === 'Withdrawal' && x.status === 'pending' ? html`<button class="small" data-cw="${x.id}">Cancel</button>` : kind === 'Deposit' && x.status === 'pending' && x.method !== 'card' ? html`<button class="small" data-view-dep="${x.id}">Details</button>` : ''}</td></tr>`)}</tbody></table></div>`
          : html`<div class="empty">Nothing yet.</div>`
      }</div>
      <div class="card"><h2>Cash ledger</h2>${
        w.transactions.length
          ? html`<div class="table-wrap"><table><thead><tr><th>Time</th><th>Type</th><th>Details</th><th class="right">Amount</th></tr></thead><tbody>${w.transactions.map(
              (t) => html`<tr><td class="small muted">${fmt.date(t.createdAt)}</td><td>${t.kind.replace(/_/g, ' ')}</td><td class="small">${t.memo || ''}</td><td class="right num ${fmt.cls(t.amountCents)}">${fmt.signedUsd(t.amountCents)}</td></tr>`
            )}</tbody></table></div>`
          : html`<div class="empty">No transactions yet.</div>`
      }</div>`;

    main.innerHTML = html`
      <div class="top"><h1>Wallet</h1></div>
      <div class="grid cols-4">
        <div class="card stat"><div class="label">Available</div><div class="value num">${fmt.usd(w.balances.cashCents)}</div><div class="small muted">Ready to trade or withdraw</div></div>
        <div class="card stat"><div class="label">On hold</div><div class="value num">${fmt.usd(w.balances.heldCents)}</div><div class="small muted">Open orders &amp; withdrawals under review</div></div>
        <div class="card stat"><div class="label">Deposits processing</div><div class="value num">${fmt.usd(pendingDepCents)}</div><div class="small muted">${pendingDeps.length} awaiting admin review</div></div>
        <div class="card stat"><div class="label">Withdrawal limit</div><div class="value num">${fmt.usd(w.dailyWithdrawalCents)}</div><div class="small muted">per 24 hours</div></div>
      </div>
      <div class="tabs wallet-tabs">${[['deposit', 'Deposit'], ['withdraw', 'Withdraw'], ['accounts', 'Payout accounts'], ['history', 'History']].map(([k, label]) => html`<button data-tab="${k}" class="${tab === k ? 'on' : ''}">${label}</button>`)}</div>
      ${tab === 'deposit' ? depositTab : tab === 'withdraw' ? withdrawTab : tab === 'accounts' ? accountsTab : historyTab}`.s;

    // Tabs
    $$('[data-tab]', main).forEach((b) => (b.onclick = () => { walletUi.tab = b.dataset.tab; load(); }));
    $$('[data-goto-tab]', main).forEach((b) => (b.onclick = (e) => { e.preventDefault(); walletUi.tab = b.dataset.gotoTab; load(); }));
    $$('[data-copy]', main).forEach((b) => (b.onclick = async () => {
      try { await navigator.clipboard.writeText(b.dataset.copy); toast('Copied'); } catch { toast('Copy failed — select the text instead', true); }
    }));
    const act = (sel, fn) => $$(sel, main).forEach((b) => (b.onclick = async () => { b.disabled = true; try { await fn(b); } catch (err) { toast(err.message, true); b.disabled = false; } }));
    act('[data-sent]', async (b) => { await api('POST', `/wallet/deposits/${b.dataset.sent}/sent`, {}); toast('Thanks — we will credit you once the payment is confirmed'); load(); });
    act('[data-cancel-dep]', async (b) => { if (!confirm('Cancel this deposit? Do not cancel if you have already sent the money.')) { b.disabled = false; return; } await api('DELETE', `/wallet/deposits/${b.dataset.cancelDep}`); toast('Deposit cancelled'); load(); });
    act('[data-view-dep]', async () => { walletUi.tab = 'deposit'; load(); });
    act('[data-cw]', async (b) => { await api('DELETE', `/wallet/withdrawals/${b.dataset.cw}`); toast('Withdrawal cancelled — funds are available again'); load(); });
    act('[data-del-pm]', async (b) => { if (!confirm('Remove this payout account?')) { b.disabled = false; return; } await api('DELETE', `/wallet/payout-methods/${b.dataset.delPm}`); toast('Payout account removed'); load(); });

    if (tab === 'deposit' && sel.id === 'crypto_wallet') {
      $$('[data-method]', main).forEach((b) => (b.onclick = () => { walletUi.method = b.dataset.method; load(); }));
      const cfg = w.crypto;
      act('[data-connect]', async () => {
        const [address] = await walletRequest('eth_requestAccounts');
        const link = await api('GET', `/wallet/crypto/link-message?address=${encodeURIComponent(address)}`);
        const signature = await walletRequest('personal_sign', [utf8ToHex(link.message), address]);
        await api('POST', '/wallet/crypto/wallets', { token: link.token, signature });
        toast(`Wallet ${shortAddr(address)} linked`);
        load();
      });
      act('[data-unlink]', async (b) => {
        if (!confirm('Unlink this wallet? You will not be able to deposit from it or withdraw to it until you link it again.')) { b.disabled = false; return; }
        await api('DELETE', `/wallet/crypto/wallets/${b.dataset.unlink}`); toast('Wallet unlinked'); load();
      });
      const form = $('#cryptoForm', main);
      if (form) {
        const upd = () => { const a = Number(form.amount.value || 0); $('#cSend', main).textContent = `${a || 0} ${cfg.token.symbol}`; $('#cCredit', main).textContent = fmt.usd(Math.round(a * 100)); };
        form.amount.oninput = upd;
        $$('[data-cdep]', main).forEach((b) => (b.onclick = () => { form.amount.value = b.dataset.cdep; upd(); }));
        onSubmit(form, async (d) => {
          const [from] = await walletRequest('eth_requestAccounts');
          if (!w.cryptoWallets.some((x) => x.address.toLowerCase() === from.toLowerCase()))
            throw new Error(`Your wallet is on account ${shortAddr(from)}, which isn't linked. Switch to ${shortAddr(w.cryptoWallets[0].address)} in your wallet, or link this one first.`);
          await ensureChain(cfg);
          const units = unitsFromDollars(d.amount, cfg.token.decimals);
          if (units <= 0n) throw new Error('Enter an amount');
          const txHash = await walletRequest('eth_sendTransaction', [{ from, to: cfg.token.address, value: '0x0', data: erc20TransferData(cfg.depositAddress, units) }]);
          toast('Sent. Waiting for the network to confirm…');
          for (let i = 0; i < 40; i++) {
            const r = await api('POST', '/wallet/crypto/deposits', { txHash }).catch((err) => ({ status: 'error', err }));
            if (r.status === 'error') { toast(r.err.message, true); break; }
            if (r.status !== 'waiting') {
              const t = r.transfers.find((x) => x.txHash === txHash.toLowerCase());
              if (t && t.status === 'credited') { toast(`${fmt.usd(t.amountCents)} added to your account`); break; }
              if (t && t.depositId) { toast('Network confirmed. Deposit processing until admin review.'); break; }
            }
            await sleep(3000);
          }
          load();
        });
      }
      if (w.cryptoTransfers.some((x) => x.status === 'pending')) setTimeout(() => { if (walletUi.tab === 'deposit' && location.hash.startsWith('#/wallet')) load(); }, 6000);
    }

    if (tab === 'deposit' && sel.id !== 'crypto_wallet') {
      $$('[data-method]', main).forEach((b) => (b.onclick = () => { walletUi.method = b.dataset.method; load(); }));
      const form = $('#depForm', main);
      const summary = () => {
        const cents = Math.round(Number(form.amount.value || 0) * 100);
        const fee = calcFee(sel.deposit, cents);
        $('#depSummary', main).innerHTML = html`
          <div><span class="muted">Method</span><span>${sel.name}</span></div>
          <div><span class="muted">You send</span><span class="num">${fmt.usd(cents + fee)}</span></div>
          <div><span class="muted">Fee</span><span class="num">${fee ? fmt.usd(fee) : 'Free'}</span></div>
          <div><span class="muted">Credited to your account</span><strong class="num">${fmt.usd(cents)}</strong></div>
          <div><span class="muted">Arrives</span><span>${sel.deposit.eta}</span></div>
          <div><span class="muted">Limits</span><span class="num">${fmt.usd(sel.deposit.minCents)} – ${fmt.usd(sel.deposit.maxCents)}</span></div>`.s;
      };
      form.amount.oninput = summary; summary();
      $$('[data-dep]', main).forEach((b) => (b.onclick = () => { form.amount.value = b.dataset.dep; summary(); }));
      if (sel.countries) {
        wireBankPicker(form);
        // Switching country swaps the bank list in place, so the amount already typed is kept.
        $$('[data-dcountry]', form).forEach((b) => (b.onclick = () => {
          walletUi.depCountry = b.dataset.dcountry;
          form.country.value = walletUi.depCountry;
          $$('[data-dcountry]', form).forEach((x) => x.classList.toggle('on', x === b));
          $('[data-dep-bank]', form).innerHTML = bankPicker('Which bank are you sending from?', w.banks[walletUi.depCountry] || []).s;
          wireBankPicker(form);
        }));
      }
      onSubmit(form, async (d) => {
        if (d.country) walletUi.depCountry = d.country;
        if (sel.countries) takeBankName(d);
        const r = await api('POST', '/wallet/deposits', { method: sel.id, amount: d.amount, network: d.network, country: d.country, fromBank: d.bankName });
        if (r.deposit.status === 'succeeded') { toast(`${fmt.usd(r.deposit.amountCents)} added to your account`); walletUi.tab = 'history'; }
        else if (sel.deposit.mode === 'manual') toast('Payment details ready — send the transfer and include your reference');
        else { toast('Deposit processing until admin review'); walletUi.tab = 'history'; }
        load();
      });
    }

    if (tab === 'withdraw' && w.payoutMethods.length) {
      const form = $('#wdForm', main);
      const byId = Object.fromEntries(w.payoutMethods.map((p) => [String(p.id), p]));
      const summary = () => {
        const p = byId[form.payoutMethodId.value] || w.payoutMethods[0];
        const m = M[p.type];
        const network = (p.label.match(/USDT (TRC20|ERC20)/) || [])[1];
        const cents = Math.round(Number(form.amount.value || 0) * 100);
        const fee = calcFee(m.withdraw, cents, network);
        $('#wdSummary', main).innerHTML = html`
          <div><span class="muted">Withdraw</span><span class="num">${fmt.usd(cents)}</span></div>
          <div><span class="muted">Fee</span><span class="num">${fee ? fmt.usd(fee) : 'No fee'}</span></div>
          <div><span class="muted">You receive</span><strong class="num">${fmt.usd(Math.max(0, cents - fee))}</strong></div>
          <div><span class="muted">Minimum</span><span class="num">${fmt.usd(m.withdraw.minCents)}</span></div>
          <div><span class="muted">Arrives</span><span>${m.withdraw.eta}</span></div>`.s;
      };
      form.amount.oninput = summary;
      $$('input[name=payoutMethodId]', form).forEach((r) => (r.onchange = summary));
      $('#wdMax', main).onclick = () => { form.amount.value = (w.balances.cashCents / 100).toFixed(2); summary(); };
      summary();
      onSubmit(form, async (d) => {
        const r = await api('POST', '/wallet/withdrawals', { amount: d.amount, payoutMethodId: Number(d.payoutMethodId), idempotencyKey: uid() });
        toast(`Withdrawal ${r.withdrawal.reference} sent for review`);
        walletUi.tab = 'history'; load();
      });
    }

    if (tab === 'accounts') {
      $$('[data-ptype]', main).forEach((b) => (b.onclick = () => { walletUi.payoutType = b.dataset.ptype; load(); }));
      $$('[data-pcountry]', main).forEach((b) => (b.onclick = () => { walletUi.payoutCountry = b.dataset.pcountry; load(); }));
      wireBankPicker($('#pmForm', main));
      onSubmit($('#pmForm', main), async (d) => {
        if (walletUi.payoutType === 'bank_transfer') takeBankName(d);
        await api('POST', '/wallet/payout-methods', { type: walletUi.payoutType, details: d });
        toast('Payout account saved'); walletUi.tab = 'withdraw'; load();
      });
    }
  };
  await load();
  return {};
};

views.invest = async (main) => {
  if (!state.instruments.length) state.instruments = (await api('GET', '/instruments')).instruments;
  const load = async () => {
    const { plans } = await api('GET', '/plans');
    main.innerHTML = html`
      <div class="top"><h1>Auto-invest</h1></div>
      <div class="grid cols-2">
        <form class="card" id="planForm">
          <h2>New recurring buy</h2>
          <p class="small muted">Buy a fixed dollar amount on a schedule (dollar-cost averaging). Runs use your available cash; if there isn't enough, that run is skipped.</p>
          <div class="field"><label>Instrument</label><select name="symbol">${state.instruments.map((i) => html`<option value="${i.symbol}">${i.symbol} — ${i.name}</option>`)}</select></div>
          <div class="field"><label>Amount per buy (USD)</label><input name="amount" type="number" min="1" step="0.01" required></div>
          <div class="field"><label>Frequency</label><select name="interval"><option value="daily">Daily</option><option value="weekly" selected>Weekly</option><option value="monthly">Monthly</option><option value="hourly">Hourly</option></select></div>
          <div class="field"><label class="row"><input type="checkbox" name="runNow" value="1" checked class="chk"> Make the first buy now</label></div>
          <div class="field"><button class="primary" type="submit">Create plan</button></div>
        </form>
        <div class="card"><h2>How it works</h2><div class="small muted stack">
          <div>Each run places a market buy for your chosen amount, including commission.</div>
          <div>Pause or delete a plan at any time; past purchases stay in your portfolio.</div>
          <div>Investing in volatile assets can lose value. Past simulated performance says nothing about real returns.</div></div></div>
      </div>
      <div class="card"><h2>Your plans</h2>${
        plans.length
          ? html`<div class="table-wrap"><table><thead><tr><th>Asset</th><th class="right">Amount</th><th>Frequency</th><th>Next run</th><th>Last run</th><th>Status</th><th></th></tr></thead><tbody>${plans.map(
              (p) => html`<tr><td><a href="${symHash(p.symbol)}">${p.symbol}</a></td><td class="right num">${fmt.usd(p.amountCents)}</td><td>${p.interval}</td>
                <td class="small">${p.active ? fmt.date(p.nextRunAt) : '—'}</td>
                <td class="small">${fmt.date(p.lastRunAt)}${p.lastError ? html`<div class="down small">${p.lastError}</div>` : ''}</td>
                <td>${badge(p.active ? 'active' : 'paused')}</td>
                <td class="right"><button class="small" data-toggle="${p.id}" data-active="${p.active ? 1 : 0}">${p.active ? 'Pause' : 'Resume'}</button> <button class="small" data-del="${p.id}">Delete</button></td></tr>`
            )}</tbody></table></div>`
          : html`<div class="empty">No plans yet.</div>`
      }</div>`.s;

    onSubmit($('#planForm', main), async (d) => {
      await api('POST', '/plans', { symbol: d.symbol, amount: d.amount, interval: d.interval, runNow: !!d.runNow });
      toast('Plan created'); load();
    });
    $$('[data-toggle]', main).forEach((b) => (b.onclick = async () => { await api('PATCH', `/plans/${b.dataset.toggle}`, { active: b.dataset.active !== '1' }); load(); }));
    $$('[data-del]', main).forEach((b) => (b.onclick = async () => { await api('DELETE', `/plans/${b.dataset.del}`); toast('Plan deleted'); load(); }));
  };
  await load();
  return {};
};

views.admin = async (main) => {
  if (state.user.role !== 'admin') { location.hash = '#/dashboard'; return {}; }
  const load = async () => {
    const [o, { withdrawals }, { users }, an, { tickets }, { deposits: pendingDeps }] = await Promise.all([
      api('GET', '/admin/overview'), api('GET', '/admin/withdrawals'), api('GET', '/admin/users'), api('GET', '/admin/analytics?days=30'), api('GET', '/admin/support'),
      api('GET', '/admin/deposits?status=pending'),
    ]);
    const onchain = await api('GET', '/admin/onchain').catch(() => ({ enabled: false, transfers: [] }));
    const needsReview = onchain.transfers.filter((t) => t.status === 'unmatched');
    const pnlReviewUsers = users.filter((u) => u.pnlReviewNeeded);
    const pendingWithdrawals = withdrawals.filter((w) => w.status === 'pending');
    const transactionReviewUsers = new Set([...pendingDeps, ...pendingWithdrawals].map((item) => item.userId));
    const pnlOnlyUsers = pnlReviewUsers.filter((u) => !transactionReviewUsers.has(u.id));
    const reviewCount = pendingDeps.length + pendingWithdrawals.length + pnlOnlyUsers.length + needsReview.length;
    const METHOD_SHORT = { bank_transfer: 'Bank', bank_ng: 'Bank (NG)', card: 'Card', crypto_usdt: 'USDT', wire_usd: 'Wire', crypto_wallet: 'Wallet' };
    const detailRows = (d) => (d ? Object.entries(d).map(([k, val]) => html`<div><span class="muted">${k.replace(/([A-Z])/g, ' $1').toLowerCase()}</span><span class="num">${val}</span><button type="button" class="small" data-copy="${val}">Copy</button></div>`) : html`<div class="muted">Legacy request: ${'see destination'}</div>`);
    const sum = (k) => an.series.reduce((t, d) => t + d[k], 0);
    main.innerHTML = html`
      <div class="top"><h1>Admin</h1><div class="spacer"></div></div>
      <div class="grid cols-4">
        <div class="card stat"><div class="label">Users</div><div class="value num">${o.users}</div></div>
        <div class="card stat"><div class="label">Withdrawals processing</div><div class="value num">${o.pendingWithdrawals}</div><div class="small muted">${balanceUsd(o.pendingWithdrawalCents, false, true)} held · ${o.pendingDeposits} deposits processing</div></div>
        <div class="card stat"><div class="label">Total deposits</div><div class="value num">${balanceUsd(o.totalDepositsCents, false, true)}</div></div>
        <div class="card stat"><div class="label">Orders today</div><div class="value num">${o.ordersToday}</div><div class="small muted">${balanceUsd(o.investedCents, false, true)} in portfolios</div></div>
      </div>
      ${reviewCount ? html`<div class="card"><div class="row"><h2>Admin review required</h2><span class="badge pending">${reviewCount} item${reviewCount === 1 ? '' : 's'}</span></div>
        <p class="small muted">${pendingDeps.length} deposits · ${pendingWithdrawals.length} withdrawals · ${pnlReviewUsers.length} users needing P&amp;L review · ${needsReview.length} unmatched crypto transfers</p>
        ${pnlReviewUsers.length ? html`<div class="grid cols-2">${pnlReviewUsers.map((u) => html`
          <div class="card"><div class="row wrap"><div><strong>${u.name}</strong><div class="small muted">${u.email}</div></div><span class="spacer"></span><button class="small" data-review-dashboard="${u.id}">View Dashboard</button></div></div>`)}</div>` : ''}
      </div>` : ''}
      <div class="card">
        <div class="row"><h2>Last 30 days</h2><span class="spacer"></span><span class="small muted">Page counts only: no cookies, no IP addresses</span></div>
        <div class="an-grid">${[['views', 'Page views'], ['signups', 'Sign-ups'], ['deposits', 'Deposits'], ['orders', 'Orders'], ['investments', 'New investments']].map(([k, label]) => html`
          <div class="an-tile"><div class="label small muted">${label}</div><div class="value num">${sum(k).toLocaleString()}</div>${barChart(an.series, k, label)}</div>`)}</div>
        ${an.topPages.length ? html`<div class="small muted an-top">Top pages: ${an.topPages.map((p, i) => html`${i ? ' · ' : ''}<span>${p.page} <strong>${p.views}</strong></span>`)}</div>` : ''}
      </div>
      <div class="card"><div class="row"><h2>Support inbox</h2>${o.openTickets ? html`<span class="badge open">${o.openTickets} open</span>` : ''}</div>${
        tickets.length
          ? html`<div class="tickets">${tickets.map((t) => html`<details class="ticket"><summary><strong>${t.reference}</strong> <span class="badge">${t.topic}</span> ${t.name} <span class="muted small">&lt;${t.email}&gt; · ${fmt.date(t.createdAt)}</span></summary>
              <p class="ticket-msg">${t.message}</p>
              <div class="row"><a href="mailto:${t.email}?subject=${encodeURIComponent(`Re: ${t.reference} ${t.topic}`)}"><button class="small primary">Reply by email</button></a><button class="small" data-close-ticket="${t.id}">Mark resolved</button></div></details>`)}</div>`
          : html`<div class="empty">No open messages.</div>`
      }</div>
      ${onchain.enabled ? html`<div class="card"><div class="row"><h2>Wallet deposits (${onchain.config.token.symbol} on ${onchain.config.chainName})</h2>${needsReview.length ? html`<span class="badge pending">${needsReview.length} to review</span>` : ''}</div>
        <p class="small muted">Deposits from linked wallets appear in the deposit queue after ${onchain.config.confirmations} confirmations and require admin approval before credit. "Needs review" means the sender's wallet isn't linked to anyone: assign it to the right user, or ignore it. Company deposit address: <span class="num">${onchain.config.depositAddress}</span></p>${
        onchain.transfers.length
          ? html`<div class="table-wrap"><table><thead><tr><th>Time</th><th>From wallet</th><th>User</th><th class="right">Amount</th><th>Status</th><th></th></tr></thead><tbody>${onchain.transfers.slice(0, 30).map((t) => html`
              <tr><td class="small muted">${fmt.date(t.createdAt)}</td><td class="num small">${shortAddr(t.from)}</td><td>${t.email || html`<span class="muted">Unknown</span>`}</td><td class="right num">${balanceUsd(t.amountCents, false, true)}</td>
                <td>${statusBadge(transferStatus(t))}</td>
                <td class="right"><a class="small" href="${t.explorer}" target="_blank" rel="noopener noreferrer">Explorer</a> ${t.status === 'unmatched' ? html`<button class="small buy" data-assign="${t.id}">Assign to user</button> <button class="small" data-ignore="${t.id}">Ignore</button>` : ''}</td></tr>`)}</tbody></table></div>`
          : html`<div class="empty">No wallet deposits yet.</div>`
      }</div>` : ''}
      <div class="card"><div class="row"><h2>Deposits to confirm</h2>${pendingDeps.length ? html`<span class="badge pending">${pendingDeps.length} waiting</span>` : ''}</div>
        <p class="small muted">All deposits remain processing until approved. Verify payment/provider status and amount before crediting the ledger.</p>${
        pendingDeps.length
          ? html`<div class="table-wrap"><table><thead><tr><th>Reference</th><th>User</th><th>Method</th><th>Provider</th><th>Target cash ($)</th><th>Target P&amp;L ($)</th><th class="right">Expected</th><th>Created</th><th>User says</th><th></th></tr></thead><tbody>${pendingDeps.map(
              (d) => html`<tr><td class="num">${d.reference}</td><td>${d.email}</td><td>${METHOD_SHORT[d.method] || d.method}${d.fromBank ? html`<div class="small muted">From ${d.fromBank}${d.fromCountry ? ` (${d.fromCountry === 'GB' ? 'UK' : d.fromCountry})` : ''}</div>` : ''}</td><td>${d.providerStatus}</td>
                <td><input aria-label="Target available cash for deposit ${d.id}" data-review-cash type="${state.hideBalances ? 'password' : 'number'}" min="0" step="0.01" placeholder="No change"></td>
                <td><input aria-label="Target P&amp;L for deposit ${d.id}" data-review-pnl type="${state.hideBalances ? 'password' : 'number'}" step="0.01" placeholder="No change"></td>
                <td class="right num">${balanceUsd(d.amountCents, false, true)}</td><td class="small muted">${fmt.date(d.createdAt)}</td>
                <td>${d.sentAt ? html`<span class="badge pending">Sent ${fmt.date(d.sentAt)}</span>` : html`<span class="small muted">Not sent yet</span>`}</td>
                <td class="right"><button class="small buy" data-confirm-dep="${d.id}" data-amount="${d.amountCents / 100}">Approve &amp; credit</button> <button class="small" data-reject-dep="${d.id}">Reject</button></td></tr>`
            )}</tbody></table></div>`
          : html`<div class="empty">Nothing to confirm.</div>`
      }</div>
      <div class="card"><h2>Withdrawal requests</h2>${
        withdrawals.length
          ? html`<div class="table-wrap"><table><thead><tr><th>Reference</th><th>User</th><th>Tier</th><th>Method</th><th class="right">Amount</th><th class="right">Fee</th><th class="right">Pay out</th><th>Target cash ($)</th><th>Target P&amp;L ($)</th><th>Status</th><th></th></tr></thead><tbody>${withdrawals.map(
              (w) => html`<tr><td class="num small">${w.reference}<div class="muted">${fmt.date(w.createdAt)}</div></td><td>${w.email}</td><td>${w.tier ? tierBadge(w.tier) : ''}</td>
                <td>${METHOD_SHORT[w.method] || w.method}${w.status === 'pending' && w.newPayoutAccount ? html` <span class="badge pending" title="Payout account added less than 48 hours before this request">New account</span>` : ''}
                  <details class="pd"><summary class="small">${w.destination}</summary><div class="kv">${detailRows(w.payoutDetails)}</div></details></td>
                <td class="right num">${balanceUsd(w.amountCents, false, true)}</td><td class="right num small">${w.feeCents ? balanceUsd(w.feeCents, false, true) : '—'}</td><td class="right num"><strong>${balanceUsd(w.receiveCents, false, true)}</strong></td>
                <td><input aria-label="Target available cash for withdrawal ${w.id}" data-review-cash type="${state.hideBalances ? 'password' : 'number'}" min="0" step="0.01" placeholder="No change"></td>
                <td><input aria-label="Target P&amp;L for withdrawal ${w.id}" data-review-pnl type="${state.hideBalances ? 'password' : 'number'}" step="0.01" placeholder="No change"></td>
                <td>${statusBadge(withdrawalStatus(w))}</td>
                <td class="right">${w.status === 'pending' ? html`<button class="small buy" data-approve="${w.id}">Approve &amp; pay</button> <button class="small" data-reject="${w.id}">Reject</button>` : html`<span class="small muted">${w.reviewNote || ''}</span>`}</td></tr>`
            )}</tbody></table></div>`
          : html`<div class="empty">No withdrawal requests.</div>`
      }</div>
      <div class="card"><h2>Users &amp; balances</h2><p class="small muted">Cash changes are append-only ledger adjustments. Saving P&amp;L clears the review flag; cash and equity remain ledger/holding based.</p>
        <div class="table-wrap"><table><thead><tr><th>ID</th><th>Name</th><th>Email</th><th>Role</th><th class="right">Balance</th><th>Available Cash ($)</th><th>Manual P&amp;L ($)</th><th>Review</th><th>Joined</th><th>Status</th><th></th></tr></thead><tbody>${users.map(
        (u) => html`<tr><td>${u.id}</td><td>${u.name}</td><td>${u.email}</td><td>${u.role}</td><td class="right num">${balanceUsd(u.balanceCents, false, true)}</td>
          <td><div class="row"><input aria-label="Available cash for ${u.email}" data-cash="${u.id}" type="${state.hideBalances ? 'password' : 'number'}" min="0" step="0.01" value="${(u.cashCents / 100).toFixed(2)}"><button class="small" data-save-cash="${u.id}">Save cash</button></div></td>
          <td><div class="row"><input aria-label="Manual P&amp;L for ${u.email}" data-pnl="${u.id}" type="${state.hideBalances ? 'password' : 'number'}" step="0.01" value="${(u.manualPnlCents / 100).toFixed(2)}"><button class="small" data-save-pnl="${u.id}">Save P&amp;L</button><button class="small" data-save-both="${u.id}">Save both</button></div></td>
          <td>${u.pnlReviewNeeded ? html`<span class="badge pending">Review needed</span><div class="small muted">${u.pnlReviewNote || ''}</div>` : html`<span class="small muted">Clear</span>`}</td>
          <td class="small muted">${fmt.date(u.createdAt)}</td><td>${badge(u.status)}</td>
          <td class="right"><button class="small" data-view-dashboard="${u.id}">View Dashboard</button> ${u.id === state.user.id ? '' : html`<button class="small" data-user="${u.id}" data-to="${u.status === 'active' ? 'suspended' : 'active'}">${u.status === 'active' ? 'Suspend' : 'Reactivate'}</button>`}</td></tr>`
      )}</tbody></table></div></div>`.s;

    const usdToCents = (raw, label, signed = false) => {
      const value = raw.trim();
      const pattern = signed ? /^-?\d+(?:\.\d{1,2})?$/ : /^\d+(?:\.\d{1,2})?$/;
      if (!pattern.test(value)) throw new Error(`Enter a valid ${label} in USD with up to two decimal places`);
      const cents = Math.round(Number(value) * 100);
      if (!Number.isSafeInteger(cents)) throw new Error(`${label} is out of range`);
      return cents;
    };
    const reviewTargets = (row) => {
      const cashValue = $('[data-review-cash]', row).value.trim();
      const pnlValue = $('[data-review-pnl]', row).value.trim();
      return {
        ...(cashValue ? { targetCashCents: usdToCents(cashValue, 'available cash') } : {}),
        ...(pnlValue ? { pnlCents: usdToCents(pnlValue, 'P&L', true) } : {}),
      };
    };
    const review = async (id, decision, row) => {
      const note = decision === 'reject' ? prompt('Reason for rejection (shown to the user):') : null;
      if (decision === 'reject' && note === null) return;
      try {
        await api('POST', `/admin/withdrawals/${id}/review`, { decision, note: note || undefined, ...reviewTargets(row) });
        toast(`Withdrawal ${decision === 'approve' ? 'approved' : 'rejected'}`); load();
      } catch (err) { toast(err.message, true); }
    };
    $$('[data-approve]', main).forEach((b) => (b.onclick = async () => {
      const w = withdrawals.find((x) => String(x.id) === b.dataset.approve);
      if (w && w.method === 'crypto_wallet') {
        const to = w.payoutDetails && w.payoutDetails.address;
        const txHash = prompt(`Send ${(w.receiveCents / 100).toFixed(2)} ${onchain.config ? onchain.config.token.symbol : 'USDC'} from the company wallet to:\n${to}\n\nThen paste the transaction hash (0x…) here. We'll check it on the network before marking this paid.`);
        if (!txHash) return;
        try {
          await api('POST', `/admin/withdrawals/${w.id}/review`, { decision: 'approve', txHash: txHash.trim(), ...reviewTargets(b.closest('tr')) });
          toast('Payment verified on-chain; withdrawal completed'); load();
        } catch (err) { toast(err.message, true); }
        return;
      }
      if (confirm('Approve and send this payout? Check the payout details first.')) review(b.dataset.approve, 'approve', b.closest('tr'));
    }));
    $$('[data-assign]', main).forEach((b) => (b.onclick = async () => {
      const email = prompt('Credit this deposit to which user? Enter their email:');
      if (!email) return;
      try { await api('POST', `/admin/onchain/${b.dataset.assign}/resolve`, { email }); toast('Assigned; after confirmations it will enter deposit review'); load(); } catch (err) { toast(err.message, true); }
    }));
    $$('[data-ignore]', main).forEach((b) => (b.onclick = async () => {
      const note = prompt('Reason for ignoring this transfer (for the audit log):', 'Unknown sender');
      if (note === null) return;
      try { await api('POST', `/admin/onchain/${b.dataset.ignore}/resolve`, { ignore: true, note }); toast('Transfer ignored'); load(); } catch (err) { toast(err.message, true); }
    }));
    $$('[data-copy]', main).forEach((b) => (b.onclick = async () => { try { await navigator.clipboard.writeText(b.dataset.copy); toast('Copied'); } catch { toast('Copy failed', true); } }));
    const reviewDep = async (id, body, msg, row) => {
      try {
        await api('POST', `/admin/deposits/${id}/review`, { ...body, ...reviewTargets(row) });
        toast(msg); load();
      } catch (err) { toast(err.message, true); }
    };
    $$('[data-confirm-dep]', main).forEach((b) => (b.onclick = () => {
      const got = prompt('Amount actually received (USD):', b.dataset.amount);
      if (got === null) return;
      reviewDep(b.dataset.confirmDep, { decision: 'confirm', receivedAmount: got }, 'Deposit approved and credited', b.closest('tr'));
    }));
    $$('[data-reject-dep]', main).forEach((b) => (b.onclick = () => {
      const note = prompt('Reason (shown to the user):', 'Payment not received');
      if (note === null) return;
      reviewDep(b.dataset.rejectDep, { decision: 'reject', note: note || undefined }, 'Deposit rejected', b.closest('tr'));
    }));
    $$('[data-save-cash]', main).forEach((b) => (b.onclick = async () => {
      const input = $(`[data-cash="${CSS.escape(b.dataset.saveCash)}"]`, main);
      const note = prompt('Reason for available cash adjustment (optional):', '');
      if (note === null) return;
      try {
        const cashCents = usdToCents(input.value, 'available cash');
        await api('PATCH', `/admin/users/${b.dataset.saveCash}/cash`, { cashCents, note: note || undefined });
        toast('Available cash updated'); load();
      } catch (err) { toast(err.message, true); }
    }));
    $$('[data-save-pnl]', main).forEach((b) => (b.onclick = async () => {
      const input = $(`[data-pnl="${CSS.escape(b.dataset.savePnl)}"]`, main);
      try {
        const pnlCents = usdToCents(input.value, 'P&L', true);
        await api('PATCH', `/admin/users/${b.dataset.savePnl}/pnl`, { pnlCents });
        toast('Manual P&L saved'); load();
      } catch (err) { toast(err.message, true); }
    }));
    $$('[data-save-both]', main).forEach((b) => (b.onclick = async () => {
      const cashInput = $(`[data-cash="${CSS.escape(b.dataset.saveBoth)}"]`, main);
      const pnlInput = $(`[data-pnl="${CSS.escape(b.dataset.saveBoth)}"]`, main);
      const note = prompt('Reason for balance adjustment (optional):', '');
      if (note === null) return;
      try {
        const cashCents = usdToCents(cashInput.value, 'available cash');
        const pnlCents = usdToCents(pnlInput.value, 'P&L', true);
        await api('PATCH', `/admin/users/${b.dataset.saveBoth}/cash`, { cashCents, pnlCents, note: note || undefined });
        toast('Available cash and Manual P&L updated'); load();
      } catch (err) { toast(err.message, true); }
    }));
    $$('[data-reject]', main).forEach((b) => (b.onclick = () => review(b.dataset.reject, 'reject', b.closest('tr'))));
    $$('[data-user]', main).forEach((b) => (b.onclick = async () => {
      try { await api('PATCH', `/admin/users/${b.dataset.user}`, { status: b.dataset.to }); load(); } catch (err) { toast(err.message, true); }
    }));
    $$('[data-view-dashboard], [data-review-dashboard]', main).forEach((b) => (b.onclick = async () => {
      state.adminPreviewUserId = Number(b.dataset.viewDashboard || b.dataset.reviewDashboard);
      try {
        await renderAdminUserDashboard(main, state.adminPreviewUserId);
      } catch (err) {
        state.adminPreviewUserId = null;
        toast(err.message, true);
      }
    }));
    $$('[data-close-ticket]', main).forEach((b) => (b.onclick = async () => {
      try { await api('PATCH', `/admin/support/${b.dataset.closeTicket}`, { status: 'closed' }); toast('Marked resolved'); load(); } catch (err) { toast(err.message, true); }
    }));
  };
  await load();
  return {};
};

// ---------- Public content pages: Learn, Legal, Support ----------
function renderBlocks(blocks) {
  return html`${blocks.map(([type, content]) => {
    if (type === 'h') return html`<h2>${content}</h2>`;
    if (type === 'p') return html`<p>${content}</p>`;
    if (type === 'ul') return html`<ul>${content.map((li) => html`<li>${li}</li>`)}</ul>`;
    if (type === 'note') return html`<div class="doc-note">${content}</div>`;
    if (type === 'dl') return html`<dl class="doc-dl">${content.map(([t, d]) => html`<dt>${t}</dt><dd>${d}</dd>`)}</dl>`;
    return '';
  })}`;
}

const LEGAL_LINKS = [['legal/terms', 'Terms of Service'], ['legal/privacy', 'Privacy Policy'], ['legal/risk', 'Risk Disclosure']];

function siteFooter(cfg) {
  return html`
    <footer class="lp-footer">
      <div class="lp-footer-top">
        <a class="brand" href="#/">${LOGO}<span>Vision Trade</span></a>
        <nav class="lp-links" aria-label="Footer">
          <a href="#/learn">Learn</a><a href="#/support">Support</a>${LEGAL_LINKS.map(([k, label]) => html`<a href="#/${k}">${label}</a>`)}
          ${cfg?.mainSiteUrl ? html`<a href="${cfg.mainSiteUrl}">Vision Enterprise</a>` : ''}
        </nav>
      </div>
      <p class="small muted"><strong>Risk warning:</strong> Trading and investing involve risk. The value of investments can go down as well as up, and you may get back less than you put in. Crypto assets are highly volatile. Past performance is not a reliable indicator of future results. Nothing on this site is investment advice. <a href="#/legal/risk">Read the full risk disclosure</a>.</p>
      <p class="small muted">Vision Trade currently operates in demo mode with simulated prices and funds. Prices shown are for illustration and are not live market data.</p>
      <p class="small muted">© ${new Date().getFullYear()} Vision Enterprise.</p>
    </footer>`;
}

// Public pages use the site header/footer when signed out, and the app shell when signed in.
async function renderPublicPage(navKey, title, bodyFn) {
  const cfg = await loadConfig();
  if (state.user) {
    const main = renderShell(navKey);
    main.innerHTML = html`<div class="doc-wrap">${bodyFn()}</div>`.s;
    return main;
  }
  document.getElementById('app').innerHTML = html`
    <div class="lp">
      <header class="lp-nav">
        <a class="brand" href="#/">${LOGO}<span>Vision Trade</span></a>
        <nav class="lp-links" aria-label="Main"><a href="#/">Home</a><a href="#/learn">Learn</a><a href="#/support">Support</a></nav>
        <div class="row"><a href="#/login" class="lp-signin">Sign in</a></div>
      </header>
      <main class="doc-wrap" id="pubMain">${bodyFn()}</main>
      ${siteFooter(cfg)}
    </div>`.s;
  document.title = `${title} · Vision Trade`;
  return $('#pubMain');
}

const views_learn = async (rest) => {
  const article = rest ? LEARN.find((a) => a.slug === rest) : null;
  if (rest && !article) { location.hash = '#/learn'; return {}; }
  if (!article) {
    await renderPublicPage('learn', 'Learn', () => html`
      <span class="lp-eyebrow">Learn</span>
      <h1>Learn the basics</h1>
      <p class="lead muted">Short, plain-English guides to trading, investing and staying safe. Start at the top if you're new.</p>
      <div class="learn-grid">${LEARN.map((a, i) => html`
        <a class="card learn-card" href="#/learn/${a.slug}">
          <div class="row small muted"><span>${i + 1}</span><span class="badge">${a.level}</span><span class="spacer"></span><span>${a.minutes} min read</span></div>
          <h3>${a.title}</h3>
          <p class="small muted">${a.summary}</p>
          <span class="small accent">Read →</span>
        </a>`)}</div>`);
    return {};
  }
  const idx = LEARN.indexOf(article);
  const next = LEARN[idx + 1];
  const prev = LEARN[idx - 1];
  await renderPublicPage('learn', article.title, () => html`
    <a href="#/learn" class="small">← All guides</a>
    <article class="doc">
      <div class="row small muted"><span class="badge">${article.level}</span><span>${article.minutes} min read</span></div>
      <h1>${article.title}</h1>
      <p class="lead muted">${article.summary}</p>
      ${renderBlocks(article.body)}
    </article>
    <div class="row wrap doc-nav">
      ${prev ? html`<a class="card" href="#/learn/${prev.slug}"><span class="small muted">← Previous</span><strong>${prev.title}</strong></a>` : html`<span></span>`}
      <span class="spacer"></span>
      ${next ? html`<a class="card right" href="#/learn/${next.slug}"><span class="small muted">Next →</span><strong>${next.title}</strong></a>` : ''}
    </div>`);
  return {};
};

const views_legal = async (rest) => {
  const doc = LEGAL[rest];
  if (!doc) { location.hash = '#/legal/terms'; return {}; }
  await renderPublicPage('legal', doc.title, () => html`
    <div class="row wrap tabs">${LEGAL_LINKS.map(([k, label]) => html`<a href="#/${k}"><button class="${k === `legal/${rest}` ? 'on' : ''}">${label}</button></a>`)}</div>
    <article class="doc">
      <h1>${doc.title}</h1>
      <p class="small muted">Effective: ${COMPANY.effective}</p>
      ${renderBlocks(doc.body)}
    </article>`);
  return {};
};

const views_support = async () => {
  const { topics, email } = await api('GET', '/support/topics');
  const main = await renderPublicPage('support', 'Support', () => html`
    <span class="lp-eyebrow">Support</span>
    <h1>How can we help?</h1>
    <p class="lead muted">Send us a message and we'll reply by email${email ? html`, or write to <a href="mailto:${email}">${email}</a>` : ''}. We aim to answer within two business days.</p>
    <div class="support-grid">
      <form class="card" id="supportForm">
        <div class="field"><label>Your name</label><input name="name" required maxlength="80" value="${state.user?.name || ''}"></div>
        <div class="field"><label>Email</label><input name="email" type="email" required value="${state.user?.email || ''}"></div>
        <div class="field"><label>Topic</label><select name="topic">${topics.map((t) => html`<option>${t}</option>`)}</select></div>
        <div class="field"><label>Message</label><textarea name="message" rows="6" required minlength="10" maxlength="4000" placeholder="Tell us what happened, and include any order or withdrawal number."></textarea></div>
        <div class="field"><button class="primary" type="submit">Send message</button></div>
        <p class="small muted">Never include your password. We will never ask for it.</p>
      </form>
      <div class="stack">
        <div class="card"><h3>Quick answers</h3><ul class="small">
          <li><a href="#/learn/getting-started">Getting started</a></li>
          <li><a href="#/learn/how-prices-work">Why my buy price is higher than the sell price</a></li>
          <li><a href="#/learn/order-types">Why my limit order hasn't filled</a></li>
          <li><a href="#/learn/portfolios-and-tiers">How investment plans and tiers work</a></li>
        </ul></div>
        <div class="card"><h3>Withdrawals</h3><p class="small muted">Withdrawals are reviewed by our team before payout. Higher investment tiers are reviewed first. You can cancel a pending withdrawal from your Wallet.</p></div>
      </div>
    </div>`);
  const form = $('#supportForm', main.closest('body'));
  onSubmit(form, async (d) => {
    const { ticket } = await api('POST', '/support', d);
    form.innerHTML = html`<h3>Message sent</h3><p>Thanks, ${d.name}. Your reference is <strong>${ticket.reference}</strong>. We'll reply to ${d.email}.</p>`.s;
  });
  return {};
};

// Privacy-friendly analytics: one count per page view, no identifiers.
function trackView(page) {
  try {
    fetch('/api/analytics/view', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ page }), keepalive: true, credentials: 'same-origin' }).catch(() => {});
  } catch {}
}

function barChart(series, key, label) {
  const max = Math.max(1, ...series.map((d) => d[key]));
  const w = 100 / series.length;
  const bars = series.map((d, i) => {
    const h = (d[key] / max) * 60;
    return `<rect x="${(i * w + w * 0.15).toFixed(2)}" y="${(64 - h).toFixed(2)}" width="${(w * 0.7).toFixed(2)}" height="${Math.max(h, d[key] ? 1 : 0).toFixed(2)}" rx="0.6"><title>${d.day}: ${d[key]} ${label}</title></rect>`;
  });
  return raw(`<svg class="mini-bars" viewBox="0 0 100 66" preserveAspectRatio="none" role="img" aria-label="${esc(label)} per day">${bars.join('')}</svg>`);
}

// ---------- Investment plans (portfolios + tiers) ----------
const ASSET_COLORS = { crypto: '#f59e0b', forex: '#60a5fa', stocks: '#a78bfa', commodities: '#fbbf24' };
const SYMBOL_COLORS = {};
const PALETTE = ['#14b8a6', '#60a5fa', '#a78bfa', '#f59e0b', '#f472b6', '#22c55e', '#fbbf24', '#38bdf8', '#fb7185'];
const colorFor = (symbol) => (SYMBOL_COLORS[symbol] ??= PALETTE[Object.keys(SYMBOL_COLORS).length % PALETTE.length]);

function allocationBar(holdings) {
  let x = 0;
  const rects = holdings.map((h) => {
    const w = h.weight ?? h.weightPct;
    const r = `<rect x="${x.toFixed(2)}" y="0" width="${Math.max(w - 0.4, 0).toFixed(2)}" height="10" rx="2" fill="${colorFor(h.symbol)}"><title>${esc(h.symbol)} ${w.toFixed(0)}%</title></rect>`;
    x += w;
    return r;
  });
  return raw(`<svg class="pl-bar" viewBox="0 0 100 10" preserveAspectRatio="none" aria-hidden="true">${rects.join('')}</svg>`);
}
const legend = (holdings) => html`<ul class="pl-legend">${holdings.map((h) => html`<li><span class="pl-swatch" data-c="${colorFor(h.symbol)}"></span>${h.symbol}<span class="muted num">${(h.weight ?? h.weightPct).toFixed(0)}%</span></li>`)}</ul>`;
const riskDots = (n) => html`<span class="pl-risk" title="Risk ${n} of 4">${[1, 2, 3, 4].map((i) => html`<span class="${i <= n ? 'on' : ''}"></span>`)}</span>`;
const tierBadge = (name) => html`<span class="tier-badge tier-${name.toLowerCase()}">${name}</span>`;
// CSP forbids inline styles, so swatch colours are applied from data attributes after render.
const paintSwatches = (root) => $$('[data-c]', root).forEach((el) => (el.style.background = el.dataset.c));
const usdRange = (t) => (t.maxCents ? `${fmt.usd(t.minCents).replace('.00', '')} – ${fmt.usd(t.maxCents - 1).replace('.00', '').replace(/99$/, '99')}` : `${fmt.usd(t.minCents).replace('.00', '')}+`);

views.portfolios = async (main) => {
  const catalog = await api('GET', '/invest/catalog');
  const load = async () => {
    const o = await api('GET', '/invest');
    const rank = (id) => catalog.tiers.findIndex((t) => t.id === id);
    const myRank = rank(o.tier.id);
    const progress = o.nextTier ? Math.min(100, (o.investedCents / o.nextTier.minCents) * 100) : 100;

    main.innerHTML = html`
      <div class="top"><h1>Invest</h1>${tierBadge(o.tier.name)}<div class="spacer"></div><a href="#/wallet"><button>Add funds</button></a></div>
      <div class="grid cols-4">
        <div class="card stat"><div class="label">Your tier</div><div class="value">${o.tier.name}</div>
          <div class="small muted">${o.tier.feeDiscountPct ? `${o.tier.feeDiscountPct}% off commission` : 'Standard commission'}</div></div>
        <div class="card stat"><div class="label">Invested</div><div class="value num">${fmt.usd(o.investedCents)}</div></div>
        <div class="card stat"><div class="label">Current value</div><div class="value num">${fmt.usd(o.valueCents)}</div></div>
        <div class="card stat"><div class="label">Profit / loss</div><div class="value num ${fmt.cls(o.pnlCents)}">${fmt.signedUsd(o.pnlCents)}</div>
          <div class="small muted">Available cash ${fmt.usd(o.cashCents)}</div></div>
      </div>

      <div class="card">
        ${o.nextTier
          ? html`<div class="row wrap"><strong>${fmt.usd(o.nextTier.remainingCents)} more invested reaches ${o.nextTier.name}</strong><span class="spacer"></span><span class="small muted">${o.nextTier.perks[0]} · ${o.nextTier.perks[1]}</span></div>`
          : html`<strong>You're at the top tier. Every portfolio is open and commission is waived.</strong>`}
        <progress class="pl-progress" max="100" value="${progress.toFixed(1)}"></progress>
        <div class="pl-tiers">${catalog.tiers.map((t, i) => html`
          <div class="pl-tier ${i === myRank ? 'current' : ''} ${i < myRank ? 'passed' : ''}">
            <div class="row">${tierBadge(t.name)}${i === myRank ? html`<span class="small accent">You are here</span>` : ''}</div>
            <div class="num small muted">${usdRange(t)} invested</div>
            <ul>${t.perks.map((p) => html`<li>${p}</li>`)}</ul>
          </div>`)}</div>
        <p class="small muted">Tiers are automatic and follow the total you have invested in portfolios. Withdrawing can move you to a lower tier.</p>
      </div>

      <h2>Choose a portfolio</h2>
      <div class="grid cols-2">${catalog.portfolios.map((p) => {
        const open = o.tier.portfolios.includes(p.id);
        const needed = catalog.tiers.find((t) => t.id === p.minTier);
        return html`
        <form class="card pl-card ${open ? '' : 'locked'}" data-portfolio="${p.id}">
          <div class="row"><h3 class="pl-name">${p.name}</h3>${riskDots(p.risk)}<span class="spacer"></span>${open ? '' : html`<span class="badge">Unlocks at ${needed.name}</span>`}</div>
          <p class="small muted">${p.summary}</p>
          ${allocationBar(p.holdings)}${legend(p.holdings)}
          <div class="row pl-invest">
            <input name="amount" type="number" min="${catalog.minInvestCents / 100}" step="0.01" placeholder="Amount (min $${catalog.minInvestCents / 100})" required>
            <button class="primary" type="submit">Invest</button>
          </div>
          ${open ? '' : html`<div class="small muted">Available once your total invested reaches ${fmt.usd(needed.minCents).replace('.00', '')}, including this investment.</div>`}
        </form>`;
      })}</div>

      <h2>Your investments</h2>
      ${o.investments.length
        ? o.investments.map((inv) => html`
          <div class="card pl-holding">
            <div class="row wrap">
              <h3 class="pl-name">${inv.name}</h3>${riskDots(inv.risk)}<span class="small muted">since ${new Date(inv.createdAt).toLocaleDateString()}</span>
              <span class="spacer"></span>
              <div class="pl-figs">
                <div><span class="small muted">Invested</span><span class="num">${fmt.usd(inv.investedCents)}</span></div>
                <div><span class="small muted">Value</span><span class="num">${fmt.usd(inv.valueCents)}</span></div>
                <div><span class="small muted">P&amp;L</span><span class="num ${fmt.cls(inv.pnlCents)}">${fmt.signedUsd(inv.pnlCents)} (${fmt.pct(inv.pnlPct)})</span></div>
              </div>
            </div>
            ${allocationBar(inv.holdings)}
            <details><summary class="small">Holdings</summary>
              <div class="table-wrap"><table><thead><tr><th>Asset</th><th class="right">Quantity</th><th class="right">Price</th><th class="right">Value</th><th class="right">Share</th></tr></thead>
              <tbody>${inv.holdings.map((h) => html`<tr><td><span class="pl-swatch" data-c="${colorFor(h.symbol)}"></span>${h.symbol} <span class="muted small">${h.name}</span></td><td class="right num">${fmt.qty(h.quantity)}</td><td class="right num">${fmt.price(h.price, h.symbol)}</td><td class="right num">${fmt.usd(h.valueCents)}</td><td class="right num">${h.weightPct.toFixed(1)}%</td></tr>`)}</tbody></table></div>
            </details>
            <div class="row wrap pl-actions">
              <form class="row" data-topup="${inv.id}"><input name="amount" type="number" min="${catalog.minInvestCents / 100}" step="0.01" placeholder="Add amount" required><button type="submit">Add money</button></form>
              <span class="spacer"></span>
              <span class="small muted">Withdraw to cash:</span>
              ${[25, 50, 100].map((pct) => html`<button class="small" data-withdraw="${inv.id}" data-pct="${pct}">${pct === 100 ? 'All' : pct + '%'}</button>`)}
            </div>
          </div>`)
        : html`<div class="card empty">No investments yet. Pick a portfolio above to start from $${catalog.minInvestCents / 100}.</div>`}

      <p class="small muted">Portfolio values move with market prices and can fall as well as rise. There is no guaranteed return. Investing in a portfolio buys the listed assets at the current price; spreads and your tier's commission apply. Demo mode: prices and funds are simulated.</p>`.s;

    paintSwatches(main);
    const busy = (b, on) => (b.disabled = on);
    $$('[data-portfolio]', main).forEach((form) => onSubmit(form, async (d) => {
      const r = await api('POST', '/invest', { portfolio: form.dataset.portfolio, amount: d.amount });
      toast(`Invested ${fmt.usd(r.spentCents)}. Your tier: ${r.tier.name}.`);
      await load();
    }));
    $$('[data-topup]', main).forEach((form) => onSubmit(form, async (d) => {
      const r = await api('POST', `/invest/${form.dataset.topup}/topup`, { amount: d.amount });
      toast(`Added ${fmt.usd(r.spentCents)}.`);
      await load();
    }));
    $$('[data-withdraw]', main).forEach((b) => (b.onclick = async () => {
      const pct = Number(b.dataset.pct);
      if (pct === 100 && !confirm('Sell everything in this portfolio and return the money to your available cash?')) return;
      busy(b, true);
      try {
        const r = await api('POST', `/invest/${b.dataset.withdraw}/withdraw`, { percent: pct });
        toast(`${fmt.usd(r.proceedsCents)} returned to your available cash.`);
        await load();
      } catch (err) { toast(err.message, true); busy(b, false); }
    }));
  };
  await load();
  const t = setInterval(() => { if (!main.contains(document.activeElement) || document.activeElement === document.body) load().catch(() => {}); }, 10000);
  return { unmount: () => clearInterval(t) };
};

// ---------- public landing page (shown at / to signed-out visitors) ----------
const CLASS_INFO = {
  crypto: { label: 'Crypto', blurb: 'Bitcoin, Ethereum, Solana and XRP, around the clock.', icon: '<path d="M9 7h5a3 3 0 0 1 0 6H9zm0 6h6a3 3 0 0 1 0 6H9zM11 4v3m0 12v3m3-18v3m0 12v3" />' },
  forex: { label: 'Forex', blurb: 'Major currency pairs against the US dollar, with tight spreads.', icon: '<path d="M4 8h13l-3-3m6 11H7l3 3" />' },
  stocks: { label: 'Stocks', blurb: 'Leading US companies, in fractional shares from $1.', icon: '<path d="M4 19V5m0 14h16M8 15l4-4 3 3 5-6" />' },
  commodities: { label: 'Commodities', blurb: 'Gold, silver and crude oil, quoted in USD.', icon: '<path d="M6 10h12l2 9H4zM9 10V7a3 3 0 0 1 6 0v3" />' },
};
const icon = (paths) => raw(`<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`);

function sparkline(points, up) {
  if (!points || points.length < 2) return '';
  const ps = points.map((p) => p.p);
  const min = Math.min(...ps), max = Math.max(...ps), span = max - min || 1;
  const d = ps.map((p, i) => `${i ? 'L' : 'M'}${((i / (ps.length - 1)) * 100).toFixed(1)},${(28 - ((p - min) / span) * 26 - 1).toFixed(1)}`).join('');
  return raw(`<svg class="lp-spark ${up ? 'up' : 'down'}" viewBox="0 0 100 28" preserveAspectRatio="none" aria-hidden="true"><path d="${d}"/></svg>`);
}

const downsample = (arr, n) => (arr.length <= n ? arr : Array.from({ length: n }, (_, i) => arr[Math.floor((i * (arr.length - 1)) / (n - 1))]));

async function renderLanding() {
  const cfg = await loadConfig();
  const [{ instruments }, catalog] = await Promise.all([api('GET', '/instruments'), api('GET', '/invest/catalog')]);
  state.instruments = instruments;
  const histories = Object.fromEntries(
    await Promise.all(instruments.map(async (i) => [i.symbol, downsample((await api('GET', `/instruments/${encodeURIComponent(i.symbol)}/history`)).history, 60)]))
  );

  const signUpUrl = cfg.localSignup ? '#/register' : cfg.mainSiteUrl ? `${cfg.mainSiteUrl}/account.html?next=trade&mode=register` : '#/login';
  const byClass = (c) => instruments.filter((i) => i.assetClass === c);
  const classes = Object.keys(CLASS_INFO);
  const heroSymbols = ['BTC-USD', 'EUR/USD', 'NVDA', 'XAU/USD'].filter((s) => instruments.some((i) => i.symbol === s));
  let heroSym = heroSymbols[0];
  let mktFilter = 'all';
  const pct = (bps) => `${(bps / 100).toFixed(bps % 10 ? 3 : 2).replace(/0+$/, '').replace(/\.$/, '')}%`;
  const feeRange = (c) => {
    const fees = byClass(c).map((i) => i.feeBps);
    const lo = Math.min(...fees), hi = Math.max(...fees);
    return lo === 0 && hi === 0 ? 'No commission' : lo === hi ? `${pct(lo)} commission` : `${pct(lo)}–${pct(hi)}`;
  };
  const spreadFrom = (c) => pct(Math.min(...byClass(c).map((i) => i.spreadBps)));

  const marketRows = () =>
    instruments
      .filter((i) => mktFilter === 'all' || i.assetClass === mktFilter)
      .map((i) => {
        const q = state.quotes.get(i.symbol) || i;
        const h = histories[i.symbol] || [];
        const up = h.length ? q.mid >= h[0].p : true;
        return html`<a class="lp-row" href="${symHash(i.symbol)}" data-sym="${i.symbol}">
          <span class="lp-row-name"><strong>${i.symbol}</strong><span class="muted small">${i.name}</span></span>
          <span class="lp-row-spark">${sparkline(h, up)}</span>
          <span class="num lp-row-price" data-lp-price="${i.symbol}">${fmt.price(q.mid, i.symbol)}</span>
          <span class="num lp-row-chg ${up ? 'up' : 'down'}" data-lp-chg="${i.symbol}">${h.length ? fmt.pct(((q.mid - h[0].p) / h[0].p) * 100) : ''}</span>
          <span class="lp-row-cta">Trade →</span>
        </a>`;
      });

  const FAQ = [
    ['Is real money involved?', 'Not yet. Vision Trade currently runs in demo mode: deposits, prices and trades are simulated so you can learn how everything works without risking anything. We will announce clearly before real-money accounts open.'],
    ['What can I trade?', `${instruments.length} instruments across crypto, forex, stocks and commodities, all priced in US dollars from one cash balance.`],
    ['How do the investment plans work?', 'Pick a portfolio (Conservative, Balanced, Growth or Aggressive) and invest from $100. Your money buys the assets in that portfolio, so its value rises and falls with their prices. Tiers (Startup, Silver, Gold, Platinum) follow how much you have invested and unlock lower commission and more portfolios. You can withdraw part or all of it back to cash at any time.'],
    ['How much do I need to start?', 'Orders start from $1, and you can buy fractions of a share or coin. Enter a dollar amount and we work out the quantity.'],
    ['What does it cost?', 'Each market has a small bid/ask spread. Crypto and commodities also carry a commission; stocks and forex have none. You always see the estimated cost before you confirm.'],
    ['How do withdrawals work?', 'Request a withdrawal from your wallet. The amount is set aside straight away, and our team reviews each request before it is paid out. You can cancel while it is pending.'],
    ['Is this investment advice?', 'No. Vision Trade does not give recommendations. You decide what to buy or sell, and prices can go down as well as up.'],
  ];

  document.getElementById('app').innerHTML = html`
    <div class="lp">
      <header class="lp-nav">
        <a class="brand" href="#/">${LOGO}<span>Vision Trade</span></a>
        <nav class="lp-links" aria-label="Main">
          <a href="#markets">Markets</a><a href="#plans">Invest</a><a href="#how">How it works</a><a href="#pricing">Pricing</a><a href="#security">Security</a><a href="#faq">FAQ</a><a href="#/learn">Learn</a>
        </nav>
        <div class="row">
          <a href="#/login" class="lp-signin">Sign in</a>
          <a href="${signUpUrl}"><button class="primary">Get started</button></a>
        </div>
      </header>

      <section class="lp-hero">
        <div class="lp-hero-copy">
          <span class="lp-eyebrow">Crypto · Forex · Stocks · Commodities</span>
          <h1>Trade global markets <span class="lp-accent">from one account.</span></h1>
          <p class="lp-lead">${instruments.length} markets with live prices, orders from $1, fractional quantities, and the full cost shown before you confirm.</p>
          <div class="row wrap lp-ctas">
            <a href="${signUpUrl}"><button class="primary lp-big">Create free account</button></a>
            <a href="#markets"><button class="lp-big">Explore markets</button></a>
          </div>
          <ul class="lp-points">
            <li>${icon('<path d="M20 6 9 17l-5-5"/>')} Practise with demo funds first</li>
            <li>${icon('<path d="M20 6 9 17l-5-5"/>')} Market, limit &amp; recurring orders</li>
            <li>${icon('<path d="M20 6 9 17l-5-5"/>')} Withdrawals reviewed by people</li>
          </ul>
        </div>
        <div class="lp-hero-card card" aria-label="Live market preview">
          <div class="lp-hero-tabs" role="tablist">${heroSymbols.map((s) => html`<button role="tab" data-hero="${s}" class="${s === heroSym ? 'on' : ''}">${s}</button>`)}</div>
          <div class="row lp-hero-head">
            <div><div class="muted small" id="lpHeroName"></div><div class="price-big num" id="lpHeroPx"></div></div>
            <div class="spacer"></div>
            <span class="lp-live"><span class="lp-dot"></span>Live</span>
          </div>
          <div class="lp-hero-chart"><canvas class="chart" id="lpChart"></canvas></div>
          <div class="lp-hero-trade">
            <div class="summary"><div><span class="muted">Bid</span><span class="num" id="lpBid"></span></div><div><span class="muted">Ask</span><span class="num" id="lpAsk"></span></div></div>
            <a href="${signUpUrl}"><button class="buy block">Buy</button></a>
            <a href="${signUpUrl}"><button class="sell block">Sell</button></a>
          </div>
        </div>
      </section>

      <div class="lp-ticker" aria-hidden="true"><div class="lp-ticker-track">${[0, 1].map(() =>
        instruments.map((i) => html`<span class="lp-tick"><strong>${i.symbol}</strong> <span class="num" data-lp-tick="${i.symbol}">${fmt.price(i.mid, i.symbol)}</span></span>`)
      )}</div></div>

      <section class="lp-section" id="markets">
        <div class="lp-head"><span class="lp-eyebrow">Markets</span><h2>Live prices across four asset classes</h2>
          <p class="muted">Every price below is streaming now. Pick a market to start trading it.</p></div>
        <div class="tabs">${['all', ...classes].map((c) => html`<button data-lpf="${c}" class="${c === mktFilter ? 'on' : ''}">${c === 'all' ? 'All' : CLASS_INFO[c].label}</button>`)}</div>
        <div class="card lp-table" id="lpMarkets"></div>
      </section>

      <section class="lp-section">
        <div class="lp-grid4">${classes.map((c) => html`
          <div class="card lp-class">
            <div class="lp-icon">${icon(CLASS_INFO[c].icon)}</div>
            <h3>${CLASS_INFO[c].label}</h3>
            <p class="muted">${CLASS_INFO[c].blurb}</p>
            <div class="small"><span class="num">${byClass(c).length}</span> markets · ${feeRange(c)}</div>
          </div>`)}</div>
      </section>

      <section class="lp-section" id="plans">
        <div class="lp-head"><span class="lp-eyebrow">Investment plans</span><h2>Invest from $${catalog.minInvestCents / 100} in a ready-made portfolio</h2>
          <p class="muted">Choose a risk level and invest one amount; we spread it across gold, currencies, stocks and crypto. Your tier rises automatically as you invest more, unlocking lower fees and more portfolios. Withdraw to cash any time.</p></div>
        <div class="lp-grid4">${catalog.tiers.map((t) => html`
          <div class="card lp-class lp-tier">
            ${tierBadge(t.name)}
            <div class="num lp-tier-range">${usdRange(t)}</div>
            <ul class="small muted">${t.perks.map((p) => html`<li>${p}</li>`)}</ul>
          </div>`)}</div>
        <div class="lp-grid4 lp-portfolios">${catalog.portfolios.map((p) => html`
          <div class="card lp-class">
            <div class="row"><h3>${p.name}</h3><span class="spacer"></span>${riskDots(p.risk)}</div>
            ${allocationBar(p.holdings)}
            <p class="muted small">${p.summary}</p>
          </div>`)}</div>
        <div class="row wrap lp-ctas"><a href="${signUpUrl}"><button class="primary lp-big">Start investing</button></a>
          <span class="small muted">Values move with the market and can fall as well as rise. No returns are guaranteed.</span></div>
      </section>

      <section class="lp-section" id="how">
        <div class="lp-head"><span class="lp-eyebrow">How it works</span><h2>From sign-up to first trade in minutes</h2></div>
        <ol class="lp-steps">
          <li class="card"><span class="lp-step">1</span><h3>Create your account</h3><p class="muted">Sign up with your email. One account works across Vision Enterprise.</p></li>
          <li class="card"><span class="lp-step">2</span><h3>Add funds</h3><p class="muted">Top up your wallet. In demo mode, funds are simulated and credited instantly.</p></li>
          <li class="card"><span class="lp-step">3</span><h3>Place your first trade</h3><p class="muted">Buy by dollar amount or quantity, set a limit price, or schedule recurring buys.</p></li>
        </ol>
      </section>

      <section class="lp-section">
        <div class="lp-head"><span class="lp-eyebrow">Features</span><h2>Built for clear, controlled trading</h2></div>
        <div class="lp-grid3">${[
          ['<path d="M4 12h16M12 4v16"/>', 'Fractional orders', 'Invest from $1 in any market. Enter dollars and we calculate the quantity.'],
          ['<path d="M3 12h4l3 8 4-16 3 8h4"/>', 'Market & limit orders', 'Buy now at the live price, or set your price and let the order fill automatically.'],
          ['<path d="M12 8v4l3 2M21 12a9 9 0 1 1-9-9"/>', 'Auto-invest', 'Recurring buys hourly, daily, weekly or monthly. Pause or stop any time.'],
          ['<path d="M4 19V5m0 14h16M8 15l4-4 3 3 5-6"/>', 'Live portfolio', 'See equity, holdings, and realised and unrealised profit or loss in real time.'],
          ['<path d="M9 7h6m-6 4h6m-6 4h4M6 3h12v18H6z"/>', 'Full statement', 'Every deposit, trade, fee and withdrawal is recorded in your transaction history.'],
          ['<path d="M12 3 4 6v6c0 5 3.5 8 8 9 4.5-1 8-4 8-9V6z"/>', 'Reviewed withdrawals', 'Withdrawals are held and checked by our team before payout, to protect your account.'],
        ].map(([ic, t, d]) => html`<div class="lp-feature"><div class="lp-icon">${icon(ic)}</div><div><h3>${t}</h3><p class="muted">${d}</p></div></div>`)}</div>
      </section>

      <section class="lp-section" id="pricing">
        <div class="lp-head"><span class="lp-eyebrow">Pricing</span><h2>Simple, visible costs</h2>
          <p class="muted">No account fees and no deposit fees. You pay the market spread, plus a commission on crypto and commodities. The estimated total is always shown before you confirm.</p></div>
        <div class="card lp-pricing table-wrap"><table>
          <thead><tr><th>Asset class</th><th>Markets</th><th>Commission</th><th>Spread from</th><th>Minimum order</th></tr></thead>
          <tbody>${classes.map((c) => html`<tr><td><strong>${CLASS_INFO[c].label}</strong></td><td class="num">${byClass(c).length}</td><td>${feeRange(c)}</td><td class="num">${spreadFrom(c)}</td><td class="num">$1</td></tr>`)}</tbody>
        </table></div>
      </section>

      <section class="lp-section lp-security" id="security">
        <div class="lp-head"><span class="lp-eyebrow">Security</span><h2>Your account, protected</h2></div>
        <div class="lp-grid3">${[
          ['Secure sign-in', 'Passwords are never stored in plain text, and sessions use secure, HTTP-only cookies.'],
          ['Every cent accounted for', 'Balances come from an append-only ledger. Funds for open orders and withdrawals are held separately until settled.'],
          ['Human-reviewed withdrawals', 'Each withdrawal is checked by our team before payout, and every admin action is logged.'],
        ].map(([t, d]) => html`<div class="lp-feature"><div class="lp-icon">${icon('<path d="M12 3 4 6v6c0 5 3.5 8 8 9 4.5-1 8-4 8-9V6z"/><path d="m9 12 2 2 4-4"/>')}</div><div><h3>${t}</h3><p class="muted">${d}</p></div></div>`)}</div>
        <p class="lp-note small">Vision Trade is currently a demonstration platform and does not hold client money. Before real-money trading opens, we will publish our licensing and the regulated partners who hold client funds.</p>
      </section>

      <section class="lp-section" id="faq">
        <div class="lp-head"><span class="lp-eyebrow">FAQ</span><h2>Common questions</h2></div>
        <div class="lp-faq">${FAQ.map(([q, a]) => html`<details class="card"><summary>${q}</summary><p class="muted">${a}</p></details>`)}</div>
      </section>

      <section class="lp-cta card">
        <div><h2>Start with demo funds today</h2><p class="muted">Open an account, add simulated funds and place your first trade in a few minutes.</p></div>
        <a href="${signUpUrl}"><button class="primary lp-big">Create free account</button></a>
      </section>

      ${siteFooter(cfg)}
    </div>`.s;

  // markets table
  const drawMarkets = () => {
    $('#lpMarkets').innerHTML = html`${marketRows()}`.s;
  };
  drawMarkets();
  $$('[data-lpf]').forEach((b) => (b.onclick = () => {
    mktFilter = b.dataset.lpf;
    $$('[data-lpf]').forEach((x) => x.classList.toggle('on', x === b));
    drawMarkets();
  }));
  // in-page anchors (the app uses hash routing, so scroll manually)
  paintSwatches(document.getElementById('app'));
  $$('a[href^="#"]:not([href^="#/"])').forEach((a) => (a.onclick = (e) => {
    e.preventDefault();
    document.getElementById(a.getAttribute('href').slice(1))?.scrollIntoView({ behavior: 'smooth' });
  }));

  // hero chart
  const canvas = $('#lpChart');
  let heroPoints = [];
  const loadHero = async (sym) => {
    heroSym = sym;
    $$('[data-hero]').forEach((b) => b.classList.toggle('on', b.dataset.hero === sym));
    heroPoints = (await api('GET', `/instruments/${encodeURIComponent(sym)}/history`)).history.slice(-240);
    paintHero(state.quotes.get(sym) || instruments.find((i) => i.symbol === sym));
  };
  const paintHero = (q) => {
    const inst = instruments.find((i) => i.symbol === heroSym);
    $('#lpHeroName').textContent = `${inst.symbol} · ${inst.name}`;
    $('#lpHeroPx').textContent = fmt.price(q.mid, heroSym);
    $('#lpBid').textContent = fmt.price(q.bid, heroSym);
    $('#lpAsk').textContent = fmt.price(q.ask, heroSym);
    drawChart(canvas, heroPoints, heroSym);
  };
  $$('[data-hero]').forEach((b) => (b.onclick = () => loadHero(b.dataset.hero)));
  await loadHero(heroSym);
  const onResize = () => drawChart(canvas, heroPoints, heroSym);
  window.addEventListener('resize', onResize);

  connectPrices();
  state.view = {
    onTick(quotes) {
      for (const q of quotes) {
        $$(`[data-lp-tick="${CSS.escape(q.symbol)}"]`).forEach((el) => (el.textContent = fmt.price(q.mid, q.symbol)));
        const px = document.querySelector(`[data-lp-price="${CSS.escape(q.symbol)}"]`);
        if (px) {
          px.textContent = fmt.price(q.mid, q.symbol);
          const h = histories[q.symbol];
          const chg = document.querySelector(`[data-lp-chg="${CSS.escape(q.symbol)}"]`);
          if (h?.length && chg) {
            const p = ((q.mid - h[0].p) / h[0].p) * 100;
            chg.textContent = fmt.pct(p);
            chg.className = `num lp-row-chg ${p >= 0 ? 'up' : 'down'}`;
          }
        }
        if (q.symbol === heroSym) {
          heroPoints.push({ t: q.ts, p: q.mid });
          if (heroPoints.length > 240) heroPoints.shift();
          paintHero(q);
        }
      }
    },
    unmount: () => window.removeEventListener('resize', onResize),
  };
}

// ---------- router ----------
async function fetchMe() {
  try {
    const res = await fetch('/api/auth/me', { credentials: 'same-origin' });
    return res.ok ? (await res.json()).user : null;
  } catch {
    return null;
  }
}

async function router() {
  const [name = '', ...rest] = location.hash.replace(/^#\/?/, '').split('/');
  state.view?.unmount?.();
  state.view = null;
  window.scrollTo(0, 0);

  const page = name === '' ? 'home' : name === 'legal' ? `legal/${rest[0] || ''}` : name;
  trackView(page);

  if (name === 'login' || name === 'register') {
    if (state.user) { location.hash = '#/dashboard'; return; }
    return renderAuth(name);
  }
  if (!state.user) state.user = await fetchMe();
  if (name === 'learn' || name === 'legal' || name === 'support') {
    if (state.user) connectPrices();
    const fn = name === 'learn' ? views_learn : name === 'legal' ? views_legal : views_support;
    try { state.view = (await fn(decodeURIComponent(rest.join('/')))) || {}; } catch (err) { toast(err.message, true); }
    return;
  }
  if (!state.user) {
    if (name === '' || name === 'home') {
      try { await renderLanding(); } catch (err) { console.error(err); location.hash = '#/login'; }
      return;
    }
    location.hash = '#/login';
    return;
  }
  if (name === '' || name === 'home') { location.hash = '#/dashboard'; return; }
  connectPrices();
  await loadConfig();
  const key = views[name] ? name : 'dashboard';
  const main = renderShell(key === 'trade' ? 'markets' : key);
  if (key === 'admin' && state.adminPreviewUserId !== null) {
    try {
      state.view = (await renderAdminUserDashboard(main, state.adminPreviewUserId)) || {};
    } catch (err) {
      state.adminPreviewUserId = null;
      main.innerHTML = html`<div class="card empty">${err.message}</div>`.s;
    }
    return;
  }
  try {
    state.view = (await views[key](main, decodeURIComponent(rest.join('/')))) || {};
  } catch (err) {
    main.innerHTML = html`<div class="card empty">${err.message}</div>`.s;
  }
}

window.addEventListener('hashchange', router);
router();
