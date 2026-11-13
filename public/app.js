// Vision Trade — single-page frontend (no build step).
// All dynamic text goes through html`` which escapes interpolated values.

const state = { user: null, quotes: new Map(), instruments: [], view: null, sse: null };

// ---------- utilities ----------
class Raw { constructor(s) { this.s = s; } }
const raw = (s) => new Raw(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const part = (v) => (v instanceof Raw ? v.s : Array.isArray(v) ? v.map(part).join('') : esc(v));
const html = (strings, ...vals) => raw(strings.reduce((out, s, i) => out + s + (i < vals.length ? part(vals[i]) : ''), ''));

const usdFmt = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const fmt = {
  usd: (cents) => usdFmt.format((cents || 0) / 100),
  signedUsd: (cents) => (cents > 0 ? '+' : '') + usdFmt.format((cents || 0) / 100),
  price(p, symbol) {
    if (p == null) return '—';
    const inst = state.instruments.find((i) => i.symbol === symbol);
    const d = inst?.assetClass === 'forex' ? 5 : p < 10 ? 4 : 2;
    return p.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
  },
  qty: (q) => Number(q).toLocaleString('en-US', { maximumFractionDigits: 8 }),
  pct: (n) => (n >= 0 ? '+' : '') + n.toFixed(2) + '%',
  date: (s) => (s ? new Date(s).toLocaleString() : '—'),
  cls: (n) => (n > 0 ? 'up' : n < 0 ? 'down' : ''),
};

async function api(method, path, body) {
  const res = await fetch('/api' + path, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
    credentials: 'same-origin',
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && path !== '/auth/login') {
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
    <div class="banner">Demo platform — all balances and trades use simulated funds and simulated prices.</div>
    <div class="auth">
      <div class="card">
        <div class="brand">${LOGO}<span>Vision Trade</span></div>
        <p>${isLogin ? 'Sign in to your account' : 'Create your trading account'}</p>
        ${showShared ? html`
          <a href="${mainLogin}"><button class="primary block" type="button">Continue with your Vision Enterprise account</button></a>
          <div class="divider small muted">or sign in with a trading-only account</div>` : ''}
        <form id="authForm">
          ${isLogin ? '' : html`<div class="field"><label>Full name</label><input name="name" required maxlength="80" autocomplete="name"></div>`}
          <div class="field"><label>Email</label><input name="email" type="email" required autocomplete="email"></div>
          <div class="field"><label>Password</label><input name="password" type="password" required minlength="${isLogin ? 1 : 8}" autocomplete="${isLogin ? 'current-password' : 'new-password'}"></div>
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
  ['orders', 'Orders'],
  ['wallet', 'Wallet'],
  ['invest', 'Auto-invest'],
];

function renderShell(active) {
  const nav = [...NAV, ...(state.user.role === 'admin' ? [['admin', 'Admin']] : [])];
  document.getElementById('app').innerHTML = html`
    <div class="banner">Demo mode — simulated funds and prices. No real money is moved.</div>
    <div class="shell">
      <aside class="side">
        <div class="brand">${LOGO}<span>Vision Trade</span></div>
        <nav class="nav">${nav.map(([k, label]) => html`<a href="#/${k}" class="${k === active ? 'active' : ''}">${label}</a>`)}</nav>
        <div class="who">
          ${state.config?.mainSiteUrl ? html`<a class="small" href="${state.config.mainSiteUrl}">← Vision Enterprise</a>` : ''}
          <div>${state.user.name}</div>
          <div>${state.user.email}</div>
          <button class="link small" id="logout">Sign out</button>
        </div>
      </aside>
      <main class="main" id="main"></main>
    </div>`.s;
  $('#logout').onclick = async () => {
    await api('POST', '/auth/logout').catch(() => {});
    state.user = null;
    location.hash = '#/login';
  };
  return $('#main');
}

// ---------- views ----------
const views = {};

views.dashboard = async (main) => {
  const load = async () => {
    const [p, { orders }] = await Promise.all([api('GET', '/portfolio'), api('GET', '/orders?limit=8')]);
    main.innerHTML = html`
      <div class="top"><h1>Dashboard</h1><div class="spacer"></div><a href="#/markets"><button class="primary">Trade</button></a></div>
      <div class="grid cols-4">
        <div class="card stat"><div class="label">Total equity</div><div class="value num">${fmt.usd(p.equityCents)}</div></div>
        <div class="card stat"><div class="label">Available cash</div><div class="value num">${fmt.usd(p.cashCents)}</div>
          ${p.heldCents ? html`<div class="small muted">${fmt.usd(p.heldCents)} on hold</div>` : ''}</div>
        <div class="card stat"><div class="label">Invested</div><div class="value num">${fmt.usd(p.investedCents)}</div></div>
        <div class="card stat"><div class="label">All-time P&amp;L</div><div class="value num ${fmt.cls(p.totalPnlCents)}">${fmt.signedUsd(p.totalPnlCents)}</div>
          <div class="small muted">vs ${fmt.usd(p.netDepositsCents)} net deposits</div></div>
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
                  <td class="right num">${fmt.usd(x.marketValueCents)}</td>
                  <td class="right num ${fmt.cls(x.unrealizedPnlCents)}">${fmt.signedUsd(x.unrealizedPnlCents)}</td>
                  <td class="right num ${fmt.cls(x.realizedPnlCents)}">${fmt.signedUsd(x.realizedPnlCents)}</td></tr>`)
              : html`<tr><td colspan="7" class="empty">No holdings yet. ${p.cashCents ? html`<a href="#/markets">Browse markets</a>` : html`<a href="#/wallet">Deposit demo funds</a> to get started.`}</td></tr>`
          }</tbody>
        </table></div>
      </div>
      <div class="card">
        <div class="row"><h2>Recent orders</h2><div class="spacer"></div><a href="#/orders" class="small">View all</a></div>
        ${ordersTable(orders, false)}
      </div>`.s;
    $$('[data-go]', main).forEach((tr) => (tr.onclick = () => (location.hash = tr.dataset.go)));
  };
  await load();
  const t = setInterval(() => load().catch(() => {}), 5000);
  return { unmount: () => clearInterval(t) };
};

function ordersTable(orders, withCancel, compact = false) {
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
      <td class="right num">${o.notionalCents != null ? fmt.usd(o.notionalCents) : '—'}</td>
      <td class="right num">${o.feeCents != null ? fmt.usd(o.feeCents) : '—'}</td>
      <td class="right num ${fmt.cls(o.realizedPnlCents)}">${o.realizedPnlCents != null ? fmt.signedUsd(o.realizedPnlCents) : '—'}</td>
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
    const fee = (notional * inst.feeBps) / 1e4;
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
      <div><span class="muted">Commission</span><span class="num">${inst.feeBps ? usdFmt.format(e.fee) : 'None (spread)'}</span></div>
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

views.wallet = async (main) => {
  const load = async () => {
    const w = await api('GET', '/wallet');
    const L = w.limits;
    main.innerHTML = html`
      <div class="top"><h1>Wallet</h1></div>
      <div class="grid cols-4">
        <div class="card stat"><div class="label">Available</div><div class="value num">${fmt.usd(w.balances.cashCents)}</div></div>
        <div class="card stat"><div class="label">On hold</div><div class="value num">${fmt.usd(w.balances.heldCents)}</div><div class="small muted">Open orders &amp; pending withdrawals</div></div>
        <div class="card stat"><div class="label">Deposit limit</div><div class="value num">${fmt.usd(L.maxDepositCents)}</div><div class="small muted">per deposit</div></div>
        <div class="card stat"><div class="label">Withdrawal limit</div><div class="value num">${fmt.usd(L.dailyWithdrawalCents)}</div><div class="small muted">per 24 hours</div></div>
      </div>
      <div class="grid cols-2">
        <form class="card" id="depForm">
          <h2>Deposit</h2>
          <p class="small muted">Payment provider: <strong>${w.paymentsProvider}</strong>. Simulated deposits are credited instantly.</p>
          <div class="field"><label>Amount (USD)</label><input name="amount" type="number" min="${L.minDepositCents / 100}" max="${L.maxDepositCents / 100}" step="0.01" required></div>
          <div class="row wrap small">${[100, 1000, 10000].map((a) => html`<button type="button" class="small" data-dep="${a}">$${a.toLocaleString()}</button>`)}</div>
          <div class="field"><button class="primary" type="submit">Deposit</button></div>
        </form>
        <form class="card" id="wdForm">
          <h2>Withdraw</h2>
          <p class="small muted">Funds are held while an administrator reviews the request.</p>
          <div class="field"><label>Amount (USD)</label><input name="amount" type="number" min="${L.minWithdrawalCents / 100}" step="0.01" required></div>
          <div class="field"><label>Destination</label><input name="destination" required minlength="3" maxlength="120" placeholder="e.g. Demo Bank ****1234"></div>
          <div class="field"><button type="submit">Request withdrawal</button></div>
        </form>
      </div>
      <div class="card"><h2>Withdrawals</h2>${
        w.withdrawals.length
          ? html`<div class="table-wrap"><table><thead><tr><th>Requested</th><th class="right">Amount</th><th>Destination</th><th>Status</th><th>Note</th><th></th></tr></thead><tbody>${w.withdrawals.map(
              (x) => html`<tr><td class="small muted">${fmt.date(x.createdAt)}</td><td class="right num">${fmt.usd(x.amountCents)}</td><td>${x.destination}</td><td>${badge(x.status)}</td><td class="small muted">${x.reviewNote || ''}</td>
                <td>${x.status === 'pending' ? html`<button class="small" data-cw="${x.id}">Cancel</button>` : ''}</td></tr>`
            )}</tbody></table></div>`
          : html`<div class="empty">No withdrawals yet.</div>`
      }</div>
      <div class="card"><h2>Transactions</h2>${
        w.transactions.length
          ? html`<div class="table-wrap"><table><thead><tr><th>Time</th><th>Type</th><th>Details</th><th class="right">Amount</th></tr></thead><tbody>${w.transactions.map(
              (t) => html`<tr><td class="small muted">${fmt.date(t.createdAt)}</td><td>${t.kind.replace(/_/g, ' ')}</td><td class="small">${t.memo || ''}</td><td class="right num ${fmt.cls(t.amountCents)}">${fmt.signedUsd(t.amountCents)}</td></tr>`
            )}</tbody></table></div>`
          : html`<div class="empty">No transactions yet.</div>`
      }</div>`.s;

    const dep = $('#depForm', main);
    $$('[data-dep]', main).forEach((b) => (b.onclick = () => (dep.amount.value = b.dataset.dep)));
    onSubmit(dep, async (d) => { await api('POST', '/wallet/deposits', { amount: d.amount }); toast(`Deposited ${usdFmt.format(d.amount)}`); load(); });
    onSubmit($('#wdForm', main), async (d) => {
      await api('POST', '/wallet/withdrawals', { ...d, idempotencyKey: uid() });
      toast('Withdrawal requested — pending review'); load();
    });
    $$('[data-cw]', main).forEach((b) => (b.onclick = async () => {
      try { await api('DELETE', `/wallet/withdrawals/${b.dataset.cw}`); toast('Withdrawal cancelled'); load(); } catch (err) { toast(err.message, true); }
    }));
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
    const [o, { withdrawals }, { users }] = await Promise.all([api('GET', '/admin/overview'), api('GET', '/admin/withdrawals'), api('GET', '/admin/users')]);
    main.innerHTML = html`
      <div class="top"><h1>Admin</h1></div>
      <div class="grid cols-4">
        <div class="card stat"><div class="label">Users</div><div class="value num">${o.users}</div></div>
        <div class="card stat"><div class="label">Pending withdrawals</div><div class="value num">${o.pendingWithdrawals}</div><div class="small muted">${fmt.usd(o.pendingWithdrawalCents)}</div></div>
        <div class="card stat"><div class="label">Total deposits</div><div class="value num">${fmt.usd(o.totalDepositsCents)}</div></div>
        <div class="card stat"><div class="label">Orders today</div><div class="value num">${o.ordersToday}</div></div>
      </div>
      <div class="card"><h2>Withdrawal requests</h2>${
        withdrawals.length
          ? html`<div class="table-wrap"><table><thead><tr><th>ID</th><th>User</th><th class="right">Amount</th><th>Destination</th><th>Requested</th><th>Status</th><th></th></tr></thead><tbody>${withdrawals.map(
              (w) => html`<tr><td>#${w.id}</td><td>${w.email}</td><td class="right num">${fmt.usd(w.amountCents)}</td><td>${w.destination}</td><td class="small muted">${fmt.date(w.createdAt)}</td><td>${badge(w.status)}</td>
                <td class="right">${w.status === 'pending' ? html`<button class="small buy" data-approve="${w.id}">Approve</button> <button class="small" data-reject="${w.id}">Reject</button>` : html`<span class="small muted">${w.reviewNote || ''}</span>`}</td></tr>`
            )}</tbody></table></div>`
          : html`<div class="empty">No withdrawal requests.</div>`
      }</div>
      <div class="card"><h2>Users</h2><div class="table-wrap"><table><thead><tr><th>ID</th><th>Name</th><th>Email</th><th>Role</th><th class="right">Balance</th><th>Joined</th><th>Status</th><th></th></tr></thead><tbody>${users.map(
        (u) => html`<tr><td>${u.id}</td><td>${u.name}</td><td>${u.email}</td><td>${u.role}</td><td class="right num">${fmt.usd(u.balanceCents)}</td><td class="small muted">${fmt.date(u.createdAt)}</td><td>${badge(u.status)}</td>
          <td class="right">${u.id === state.user.id ? '' : html`<button class="small" data-user="${u.id}" data-to="${u.status === 'active' ? 'suspended' : 'active'}">${u.status === 'active' ? 'Suspend' : 'Reactivate'}</button>`}</td></tr>`
      )}</tbody></table></div></div>`.s;

    const review = async (id, decision) => {
      const note = decision === 'reject' ? prompt('Reason for rejection (shown to the user):') : null;
      if (decision === 'reject' && note === null) return;
      try { await api('POST', `/admin/withdrawals/${id}/review`, { decision, note: note || undefined }); toast(`Withdrawal ${decision === 'approve' ? 'approved' : 'rejected'}`); load(); } catch (err) { toast(err.message, true); }
    };
    $$('[data-approve]', main).forEach((b) => (b.onclick = () => review(b.dataset.approve, 'approve')));
    $$('[data-reject]', main).forEach((b) => (b.onclick = () => review(b.dataset.reject, 'reject')));
    $$('[data-user]', main).forEach((b) => (b.onclick = async () => {
      try { await api('PATCH', `/admin/users/${b.dataset.user}`, { status: b.dataset.to }); load(); } catch (err) { toast(err.message, true); }
    }));
  };
  await load();
  return {};
};

// ---------- router ----------
async function router() {
  const [, name = 'dashboard', ...rest] = location.hash.replace(/^#/, '').split('/');
  state.view?.unmount?.();
  state.view = null;

  if (name === 'login' || name === 'register') {
    if (state.user) { location.hash = '#/dashboard'; return; }
    return renderAuth(name);
  }
  if (!state.user) {
    try { state.user = (await api('GET', '/auth/me')).user; } catch { location.hash = '#/login'; return; }
  }
  connectPrices();
  await loadConfig();
  const key = views[name] ? name : 'dashboard';
  const main = renderShell(key === 'trade' ? 'markets' : key);
  try {
    state.view = (await views[key](main, decodeURIComponent(rest.join('/')))) || {};
  } catch (err) {
    main.innerHTML = html`<div class="card empty">${err.message}</div>`.s;
  }
}

window.addEventListener('hashchange', router);
router();
