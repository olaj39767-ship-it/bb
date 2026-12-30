const $ = (selector) => document.querySelector(selector);
const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
// Whole naira show no decimals; anything with kobo shows both digits (₦12,714.30, not ₦12,714.3)
const money = (kobo) => `${kobo < 0 ? '-' : ''}₦${(Math.abs(kobo) / 100).toLocaleString('en-NG', { minimumFractionDigits: Math.round(kobo) % 100 ? 2 : 0, maximumFractionDigits: 2 })}`;
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const val = (selector) => $(selector)?.value ?? '';
const splitKey = (text) => [text.slice(0, text.indexOf(':')), text.slice(text.indexOf(':') + 1)];

const icon = (paths) => `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
const NAV = {
  home: ['Home', icon('<path d="M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-7H9v7H4a1 1 0 0 1-1-1z"/>')],
  record: ['Record', icon('<circle cx="12" cy="12" r="9"/><path d="M12 8v8M8 12h8"/>')],
  stock: ['Stock', icon('<path d="m12 3 9 5v8l-9 5-9-5V8z"/><path d="m3 8 9 5 9-5M12 13v8"/>')],
  people: ['People', icon('<circle cx="9" cy="8" r="4"/><path d="M2 21a7 7 0 0 1 14 0M16 4a4 4 0 0 1 0 8M19 15a7 7 0 0 1 3 6"/>')],
  reports: ['Reports', icon('<path d="M4 20V10M12 20V4M20 20v-7"/>')],
  activity: ['Activity', icon('<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>')],
};
let tab = 'home';
let preset = 'month'; // longest period first; people narrow down from there
let data;
const view = { record: 'sale', people: 'customer', reports: 'pnl', activity: 'all' };

// Shows one of: the opening splash, the login form, the app
function show(screen) {
  for (const id of ['splash', 'login', 'app']) $(`#${id}`).hidden = id !== screen;
}

// ---- Loading feedback ------------------------------------------------------
// Every request runs the thin bar at the top, except the quiet once-a-minute refresh.
let inFlight = 0;
async function api(url, body, { silent = false } = {}) {
  if (!silent) $('#bar').classList.toggle('on', ++inFlight > 0);
  try {
    const response = await fetch(url, body ? {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    } : undefined).catch(() => { throw new Error('No connection. Check your internet and try again.'); });
    const result = await response.json().catch(() => ({}));
    if (response.status === 401 && url !== '/api/login') show('login');
    if (!response.ok) throw new Error(result.error || 'Something went wrong.');
    return result;
  } finally {
    if (!silent) $('#bar').classList.toggle('on', --inFlight > 0);
  }
}

// Puts a spinner in a button until the work is done, and stops it being pressed twice.
let working = 0;
async function withBusy(button, label, work) {
  if (!button) return work();
  if (button.classList.contains('busy')) return undefined;
  const { innerHTML } = button;
  const row = button.closest('tr');
  working++;
  button.style.minWidth = `${button.offsetWidth}px`;
  button.classList.add('busy');
  button.disabled = true;
  button.setAttribute('aria-busy', 'true');
  button.innerHTML = `<i class="spinner" aria-hidden="true"></i>${label ? esc(label) : `<span class="sr-only">Working…</span>`}`;
  row?.classList.add('row-busy');
  try { return await work(); }
  finally {
    working--;
    button.innerHTML = innerHTML;
    button.classList.remove('busy');
    button.disabled = false;
    button.removeAttribute('aria-busy');
    button.style.minWidth = '';
    row?.classList.remove('row-busy');
  }
}

// Plays the entrance animation for a page people have just opened (never for background refreshes)
function animateIn() {
  const page = $('#page');
  page.classList.remove('enter');
  void page.offsetWidth; // restart it
  page.classList.add('enter');
  clearTimeout(animateIn.timer);
  animateIn.timer = setTimeout(() => page.classList.remove('enter'), 1200);
}

// Grey shapes where the numbers will be, shown the moment the password is accepted
function showSkeleton() {
  data = undefined;
  drawNav();
  drawFilters();
  const block = (height) => `<div class="bone" style="height:${height}px"></div>`;
  $('#page').innerHTML = `<div class="home" role="status" aria-label="Loading your dashboard">
    <div class="home-main">${block(298)}<div class="minis">${block(128).repeat(3)}</div>${block(240)}</div>
    <div class="home-side">${block(102)}${block(190)}${block(180)}</div></div>`;
  show('app');
}

// ---- Toasts -------------------------------------------------------------
// toast('Saved', { type, detail, action: { label, run } }). toast(msg, true) still means error.
const feed = []; // this session's events, newest first, shown in the notification panel
const TOAST_ICONS = { success: '✓', error: '!', warning: '!', info: 'i' };

function toast(message, options = {}) {
  if (typeof options === 'boolean') options = { type: options ? 'error' : 'success' };
  const { type = 'success', detail = '', action } = options;
  const life = options.duration ?? (action ? 9000 : type === 'error' ? 6500 : 4200);
  feed.unshift({ message, detail, type, at: new Date() });
  feed.length = Math.min(feed.length, 25);

  const box = $('#toasts');
  while (box.children.length >= 4) box.firstElementChild.remove();
  const element = document.createElement('div');
  element.className = `toast ${type}`;
  element.setAttribute('role', type === 'error' ? 'alert' : 'status');
  element.style.setProperty('--life', `${life}ms`);
  element.innerHTML = `<span class="toast-icon" aria-hidden="true">${TOAST_ICONS[type] ?? 'i'}</span>
    <div class="toast-body"><b>${esc(message)}</b>${detail ? `<span>${esc(detail)}</span>` : ''}</div>
    ${action ? `<button type="button" class="toast-action">${esc(action.label)}</button>` : ''}
    <button type="button" class="toast-close" aria-label="Dismiss">×</button><i class="toast-timer"></i>`;
  const dismiss = () => {
    if (element.classList.contains('leaving')) return;
    element.classList.add('leaving');
    setTimeout(() => element.remove(), 220);
  };
  element.querySelector('.toast-close').addEventListener('click', dismiss);
  element.querySelector('.toast-timer').addEventListener('animationend', dismiss);
  element.querySelector('.toast-action')?.addEventListener('click', async (event) => { await withBusy(event.currentTarget, null, action.run); dismiss(); });
  box.append(element);
  // An open dialog covers the page, so lift the messages above it
  if (box.showPopover && document.querySelector('dialog[open]')) {
    if (box.matches(':popover-open')) box.hidePopover();
    box.showPopover();
  }
  if (!$('#notif-panel').hidden) renderNotifications();
}

// ---- Notifications --------------------------------------------------------
// Things that need attention right now, worked out from the latest data.
function alerts() {
  if (!data) return [];
  const list = [];
  const names = (items) => items.slice(0, 3).map((item) => item.name).join(', ') + (items.length > 3 ? ` and ${items.length - 3} more` : '');
  const out = data.stock.items.filter((p) => p.stock === 0);
  const low = data.stock.items.filter((p) => p.low && p.stock > 0);
  if (out.length) list.push({ id: 'out', kind: 'bad', go: 'stock', title: `${plural(out.length, 'product')} out of stock`, text: names(out) });
  if (low.length) list.push({ id: 'low', kind: 'warn', go: 'stock', title: `${plural(low.length, 'product')} running low`, text: names(low) });
  if (data.customers.overdue) list.push({ id: 'overdue', kind: 'bad', go: 'people:customer', title: `${money(data.customers.overdue)} is over 30 days late`, text: 'Customers who have not paid for a month or more' });
  if (data.suppliers.overdue) list.push({ id: 'supplier-overdue', kind: 'warn', go: 'people:supplier', title: `${money(data.suppliers.overdue)} of supplier bills is over 30 days old`, text: 'Pay these to stay in good standing' });
  const reorder = data.projections.items.filter((p) => p.status === 'reorder');
  if (reorder.length) list.push({ id: 'reorder', kind: 'info', go: 'reports:forecast', title: `${plural(reorder.length, 'product')} to reorder soon`, text: names(reorder) });
  const t = data.trash;
  const soon = [...t.records, ...t.products, ...t.customers, ...t.suppliers].filter((item) => item.daysLeft <= 2).length;
  if (soon) list.push({ id: 'trash', kind: 'warn', go: 'activity:deleted', title: `${plural(soon, 'deleted item')} will be erased within 2 days`, text: 'Restore anything you still need' });
  return list;
}

const alertItems = (list) => list.map((a) =>
  `<button type="button" class="notif-item ${a.kind}" data-go="${a.go}"><span class="notif-dot"></span><span><b>${esc(a.title)}</b><small>${esc(a.text)}</small></span></button>`).join('');

let knownAlerts = null;
// After a refresh, pop a toast for any alert that was not there before (the first load just records what exists)
function announceNewAlerts(quiet = false) {
  const current = alerts();
  if (knownAlerts && !quiet) current.filter((a) => !knownAlerts.has(a.id)).forEach((a) => toast(a.title, { type: a.kind === 'bad' ? 'error' : a.kind === 'warn' ? 'warning' : 'info', detail: a.text, duration: 7000 }));
  knownAlerts = new Set(current.map((a) => a.id));
}

const clock = (date) => date.toLocaleTimeString('en-NG', { hour: '2-digit', minute: '2-digit' });

function renderNotifications() {
  const list = alerts();
  const count = $('#bell-count');
  count.hidden = !list.length;
  count.textContent = list.length;
  $('#bell').setAttribute('aria-label', list.length ? `Notifications, ${list.length} need attention` : 'Notifications');
  $('#notif-panel').innerHTML = `<div class="notif-head"><h2>Notifications</h2>${feed.length ? '<button type="button" class="small-button" data-clear-feed>Clear</button>' : ''}</div>
    <p class="nav-label">NEEDS ATTENTION</p>
    ${list.length ? alertItems(list) : '<p class="notif-empty">You are all caught up.</p>'}
    <p class="nav-label">THIS SESSION</p>
    ${feed.length ? feed.slice(0, 8).map((e) => `<div class="notif-event ${e.type}"><span class="toast-icon" aria-hidden="true">${TOAST_ICONS[e.type] ?? 'i'}</span><span><b>${esc(e.message)}</b>${e.detail ? `<small>${esc(e.detail)}</small>` : ''}</span><time>${clock(e.at)}</time></div>`).join('')
      : '<p class="notif-empty">Things you do will be listed here.</p>'}`;
}

function toggleNotifications(open = $('#notif-panel').hidden) {
  $('#notif-panel').hidden = !open;
  $('#bell').setAttribute('aria-expanded', String(open));
  if (open) renderNotifications();
}

// ---- Loading the data ------------------------------------------------------
let latestLoad = 0;
async function load({ quiet = false, silent = false, animate = false } = {}) {
  const mine = ++latestLoad;
  const query = new URLSearchParams(preset === 'custom' ? { from: $('#from').value, to: $('#to').value } : { period: preset });
  const fresh = await api(`/api/state?${query}`, undefined, { silent });
  if (mine !== latestLoad) return; // a newer request was made meanwhile; let that one win
  data = fresh;
  if (preset !== 'custom') [$('#from').value, $('#to').value] = [data.summary.from, data.summary.to];
  $('#company').textContent = data.company;
  $('#today').textContent = new Date(`${data.today}T00:00:00Z`).toLocaleDateString('en-NG', {
    weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC',
  }).toUpperCase();
  const opening = $('#app').hidden;
  show('app');
  render();
  if (animate || opening) animateIn();
  announceNewAlerts(quiet);
}

// Changing the period: mark the choice at once and fade the old numbers until the new ones arrive
async function changePeriod() {
  drawFilters();
  if (!data) return;
  const page = $('#page');
  page.classList.add('stale');
  page.setAttribute('aria-busy', 'true');
  const mine = latestLoad + 1;
  try { await load({ animate: true }); }
  catch (error) { toast(error.message, { type: 'error' }); }
  finally { if (mine === latestLoad) { page.classList.remove('stale'); page.removeAttribute('aria-busy'); } }
}

// ---- Small building blocks ---------------------------------------------
function table(headers, rows, emptyText) {
  if (!rows.length) return `<p class="empty">${esc(emptyText)}</p>`;
  return `<div class="scroll"><table><thead><tr>${headers.map((header) => `<th class="${header.right ? 'num' : ''}">${header.label}</th>`).join('')}</tr></thead><tbody>${rows.join('')}</tbody></table></div>`;
}

// On phones a wide table turns into cards, so each cell needs to carry its own column name (the CSS shows it)
function labelTables(root) {
  root.querySelectorAll('.scroll table').forEach((element) => {
    const labels = [...element.querySelectorAll('th')].map((th) => th.textContent);
    if (labels.length < 4) return; // narrow enough to stay a table
    element.classList.add('cards');
    element.querySelectorAll('tbody tr').forEach((tr) => {
      [...tr.cells].forEach((td, i) => { td.dataset.label = labels[i]; });
      (tr.querySelector('.product-cell') ?? tr.querySelector('.wrap') ?? tr.cells[0]).classList.add('title');
    });
  });
}

const actionButton = (label, attrs, extraClass = '') => `<button type="button" class="small-button ${extraClass}" ${attrs}>${label}</button>`;
const heading = (title, actions = '') => `<div class="page-heading"><h2>${title}</h2>${actions ? `<div class="page-heading-actions">${actions}</div>` : ''}</div>`;
const segmented = (group, options, current) =>
  `<div class="segmented" role="tablist">${options.map(([value, label]) =>
    `<button type="button" role="tab" aria-selected="${value === current}" class="${value === current ? 'on' : ''}" data-seg="${group}:${value}">${label}</button>`).join('')}</div>`;

function statusBadge(status) {
  const labels = { healthy: ['Healthy', 'good'], reorder: ['Reorder soon', 'warn'], out: ['Out of stock', 'bad'], 'no-sales': ['No sales yet', ''] };
  const [label, kind] = labels[status] || ['Review', ''];
  return `<span class="badge ${kind}">${label}</span>`;
}

// One plain-English line for any record
function describeEntry(e) {
  const who = e.customer || e.supplier;
  const unpaid = ['sale', 'restock'].includes(e.type) && e.paid < e.amount ? ` <span class="badge warn">${money(e.amount - e.paid)} unpaid</span>` : '';
  switch (e.type) {
    case 'sale': return `Sold ${e.qty} × ${esc(e.product)}${who ? ` to ${esc(who)}` : ''}${unpaid}`;
    case 'restock': return `Bought ${e.qty} × ${esc(e.product)}${who ? ` from ${esc(who)}` : ''}${unpaid}`;
    case 'opening': return `Starting stock: ${e.qty} × ${esc(e.product)}`;
    case 'damage': return `Lost ${e.qty} × ${esc(e.product)}${e.note ? ` <span class="muted">· ${esc(e.note)}</span>` : ''}`;
    case 'expense': return esc(e.note);
    case 'payment': return who ? `Payment from ${esc(who)}` : 'Customer payment';
    case 'supplier_payment': return who ? `Paid ${esc(who)}` : 'Supplier payment';
    default: return esc(e.note);
  }
}

// ---- Keeping what people are typing across redraws -----------------------
// A page redraw replaces its HTML, so remember typed values, focus and scroll, and put them back.
const KEPT = '[data-action] [name], #stock-search, #people-search, #people-settled, #activity-filter';
const keyOf = (element) => element.id || `${element.form?.dataset.action}.${element.name}`;
const valueOf = (element) => (element.type === 'checkbox' ? element.checked : element.value);

function snapshotUi() {
  const fields = {};
  document.querySelectorAll(KEPT).forEach((element) => { fields[keyOf(element)] = valueOf(element); });
  const active = document.activeElement;
  return {
    fields,
    focus: active && active.matches?.(KEPT) ? { key: keyOf(active), start: active.selectionStart, end: active.selectionEnd } : null,
    open: [...document.querySelectorAll('details[id]')].filter((el) => el.open).map((el) => el.id),
    scroll: window.scrollY,
  };
}

function restoreUi(snap) {
  document.querySelectorAll(KEPT).forEach((element) => {
    const value = snap.fields[keyOf(element)];
    if (value === undefined || value === '' || value === false) return;
    if (element.type === 'checkbox') element.checked = value;
    // A <select> only accepts values that still exist as options
    else if (element.tagName !== 'SELECT' || [...element.options].some((option) => option.value === value)) element.value = value;
  });
  snap.open.forEach((id) => { const el = document.getElementById(id); if (el) el.open = true; });
  document.querySelectorAll('form[data-action]').forEach(syncCredit);
  if (snap.focus) {
    const element = [...document.querySelectorAll(KEPT)].find((candidate) => keyOf(candidate) === snap.focus.key);
    if (element) {
      element.focus({ preventScroll: true });
      if (snap.focus.start != null) try { element.setSelectionRange(snap.focus.start, snap.focus.end); } catch { /* not a text field */ }
    }
  }
  window.scrollTo(0, snap.scroll);
}

// "Not paid in full yet" reveals the amount paid so far and makes the customer/supplier name required
function syncCredit(form) {
  const box = form.elements.credit;
  if (!box) return;
  const paid = form.elements.paid;
  paid.disabled = !box.checked;
  paid.closest('label').hidden = !box.checked;
  for (const name of ['customer', 'supplier']) if (form.elements[name]) form.elements[name].required = box.checked;
}

function render() {
  if (!data) return; // still loading
  const snap = snapshotUi();
  draw();
  restoreUi(snap);
}

// ---- Pages ---------------------------------------------------------------
// Short amounts for chart axes: ₦250k, ₦1.2m
const shortMoney = (kobo) => {
  const n = Math.abs(kobo) / 100;
  const text = n >= 1e6 ? `${+(n / 1e6).toFixed(2)}m` : n >= 1e3 ? `${+(n / 1e3).toFixed(1)}k` : `${+n.toFixed(0)}`;
  return `${kobo < 0 ? '-' : ''}₦${text}`;
};
const dateText = (key, options) => new Date(`${key.length === 7 ? `${key}-01` : key}T00:00:00Z`).toLocaleDateString('en-GB', { timeZone: 'UTC', ...options });
const COLORS = { sales: '#1e4fc2', profit: '#4f90ce' };

function trendChart(id, series, extra = {}) {
  const t = data.trend, monthly = t.unit === 'month';
  return chartBox(id, {
    labels: t.points.map((p) => dateText(p.key, monthly ? { month: 'short' } : { day: 'numeric', month: 'short' })),
    titles: t.points.map((p) => dateText(p.key, monthly ? { month: 'long', year: 'numeric' } : { weekday: 'short', day: 'numeric', month: 'short' })),
    series: series.map(({ field, ...s }) => ({ ...s, values: t.points.map((p) => p[field]) })),
    format: money, tick: shortMoney, ...extra,
  });
}

// Profit made so far this month against the target
function goalChart() {
  const g = data.goal;
  const days = Array.from({ length: g.daysInMonth }, (_, i) => `${g.month}-${String(i + 1).padStart(2, '0')}`);
  return chartBox('goal', {
    labels: days.map((d) => dateText(d, { day: 'numeric', month: 'short' })),
    series: [{ name: 'Profit so far', color: COLORS.sales, area: true, values: days.map((_, i) => g.progress[i] ?? null) }],
    marker: { value: g.target, label: `Target ${shortMoney(g.target)}` },
    format: money, tick: shortMoney, height: 240, summary: `Profit so far this month: ${money(g.soFar)} of a ${money(g.target)} target`,
  });
}
const goalDone = (g) => Math.min(100, Math.max(0, Math.floor((g.soFar / g.target) * 100)));

function targetCard() {
  const g = data.goal;
  if (!g.target) return `<div class="panel card side-target"><h2>Monthly target</h2><p class="muted">Set a profit target and see here if you are on track.</p><button type="button" class="primary" data-go="reports:goal">Set a target</button></div>`;
  const status = g.reached ? '<span class="badge good">✓ Reached</span>' : g.onTrack ? '<span class="badge good">✓ On track</span>' : '<span class="badge warn">! Behind</span>';
  return `<div class="panel card side-target"><div class="card-head"><h2>${esc(monthName(g.month).split(' ')[0])} target</h2>${status}</div>
    <p class="target-line"><b>${money(g.soFar)}</b> <span class="muted">of ${money(g.target)} profit</span></p>
    <div class="meter" role="img" aria-label="${goalDone(g)}% of target"><i style="width:${goalDone(g)}%"></i></div>
    <p class="muted small">${g.reached ? 'Well done. You have hit this month\'s target.' : `${money(g.remaining)} to go, ${g.daysLeft ? `${plural(g.daysLeft, 'day')} left` : 'last day of the month'}.`}</p>
    <button type="button" class="link" data-go="reports:goal">${g.reached ? 'See the details' : 'What to sell to get there'}</button></div>`;
}

// Horizontal bars, best seller first
function productBars(limit = 5) {
  const items = [...data.pnl.products].sort((a, b) => b.revenue - a.revenue);
  if (!items.length) return '<p class="empty">No sales in this period.</p>';
  const top = Math.max(1, items[0].revenue);
  return `<ul class="bars">${items.slice(0, limit).map((p) => `<li><span>${esc(p.name)}<small>${p.qty} sold</small></span><b>${money(p.revenue)}</b><i style="width:${Math.max(1, (p.revenue / top) * 100)}%"></i></li>`).join('')}</ul>`;
}

function growthPill() {
  const { previous, revenue, days } = data.pnl;
  if (!previous.revenue) return '';
  const change = Math.round(((revenue - previous.revenue) / previous.revenue) * 100);
  const than = days === 1 ? 'the day before' : `the ${days} days before`;
  return `<span class="growth">${change === 0 ? 'Same as' : `<b>${change > 0 ? '▲' : '▼'} ${Math.abs(change).toLocaleString('en-NG')}%</b> vs`} ${than}</span>`;
}

function pageHome() {
  const s = data.summary, c = data.customers, v = data.suppliers;
  const list = alerts();
  const recent = data.history.slice(0, 6).map((e) =>
    `<tr><td class="date">${esc(dateText(e.day, { day: 'numeric', month: 'short' }))}</td><td class="wrap">${describeEntry(e)}</td><td class="num">${money(e.amount)}</td></tr>`);
  const mini = (label, value, field, color, cls = '') => `<div class="panel mini"><span>${label}</span><strong class="${cls}">${value}</strong>
    ${chartBox(`spark-${field}`, { spark: true, labels: data.trend.points.map((p) => p.key), series: [{ name: label, color, values: data.trend.points.map((p) => p[field]) }] })}</div>`;
  const owed = (label, total, note, go) => `<button type="button" class="owed" data-go="${go}"><span>${label}<small>${note}</small></span><b class="${total ? 'warning' : ''}">${money(total)}</b></button>`;
  return `<div class="home">
    <div class="home-main">
      <section class="hero">
        <div class="hero-head"><div><span>Total sales</span><strong>${money(s.revenue)}</strong></div>${growthPill()}</div>
        ${trendChart('hero', [{ field: 'revenue', name: 'Sales', color: '#7fb2ee', area: true }], { height: 190, summary: `Sales over time, ${money(s.revenue)} in total` })}
        ${data.trend.widened ? '<p class="hero-note">The line shows the last 7 days.</p>' : ''}
      </section>
      <div class="minis">
        ${mini('Profit', money(s.netProfit), 'profit', COLORS.sales, s.netProfit < 0 ? 'negative' : '')}
        ${mini('Expenses', money(s.expenses), 'expenses', COLORS.sales)}
        ${mini('Number of sales', s.salesCount.toLocaleString('en-NG'), 'sales', COLORS.sales)}
      </div>
      <div class="panel card best"><h2>Best sellers</h2>${productBars()}</div>
      <div class="panel card recent"><div class="card-head"><h2>Recent activity</h2><button type="button" class="link" data-go="activity">See all</button></div>
        ${table([{ label: 'Date' }, { label: 'What' }, { label: 'Amount', right: true }], recent, 'Nothing recorded in this period.')}</div>
    </div>
    <div class="home-side">
      <div class="quick-actions">
        ${data.stock.items.length ? '<button type="button" class="primary" data-go="record:sale">＋ Record a sale</button>' : '<button type="button" class="primary" data-add-product>＋ Add your first product</button>'}
        <button type="button" data-go="record:stock">Stock in</button>
        <button type="button" data-go="record:expense">Expense</button>
        ${data.stock.items.length ? '<button type="button" class="wide-button" data-add-product>Add product</button>' : ''}
      </div>
      ${targetCard()}
      <div class="panel card side-owed"><h2>Money owed</h2>
        ${owed('Customers owe you', c.total, c.owingCount ? plural(c.owingCount, 'customer') : 'All paid up', 'people:customer')}
        ${owed('You owe suppliers', v.total, v.owingCount ? plural(v.owingCount, 'supplier') : 'All paid up', 'people:supplier')}</div>
      <div class="panel card side-alerts"><h2>Needs attention</h2>${list.length ? `<div class="attention">${alertItems(list)}</div>` : '<p class="empty">All good. Nothing needs attention.</p>'}</div>
    </div>
  </div>`;
}

const RECORD_TYPES = [['sale', 'Sale'], ['stock', 'Stock in'], ['expense', 'Expense'], ['loss', 'Loss']];

function pageRecord() {
  const options = '<option value="">Choose a product</option>' + data.stock.items.map((p) => `<option value="${p.id}">${esc(p.name)} (${p.stock} in stock)</option>`).join('');
  const product = `<label>Product<select name="productId" required>${options}</select></label>
    <button type="button" class="link new-product-link" data-add-product>＋ Add a new product</button>`;
  const qty = (label) => `<label>${label}<input name="qty" inputmode="numeric" required></label>`;
  const credit = `<label class="check"><input type="checkbox" name="credit"> Not paid in full yet</label>
    <label hidden>Paid so far (₦)<input name="paid" inputmode="decimal" value="0" disabled></label>`;
  const forms = {
    sale: ['sell', 'Save sale', `${product}${qty('Quantity')}
      <label>Customer <span class="muted">(optional)</span><input name="customer" list="customer-names" autocomplete="off"></label>${credit}
      <details class="more"><summary>More options</summary><label>Different price per unit (₦)<input name="price" inputmode="decimal" placeholder="Leave blank for the usual price"></label></details>`],
    stock: ['restock', 'Save stock', `${product}${qty('Quantity received')}
      <label>Supplier <span class="muted">(optional)</span><input name="supplier" list="supplier-names" autocomplete="off"></label>${credit}
      <details class="more"><summary>More options</summary><label>Cost per unit (₦)<input name="cost" inputmode="decimal" placeholder="Leave blank for the current cost"></label></details>`],
    expense: ['expense', 'Save expense', `<label>Amount (₦)<input name="amount" inputmode="decimal" required></label>
      <label>What was it for?<input name="note" placeholder="e.g. Diesel" required></label>`],
    loss: ['damage', 'Save loss', `${product}${qty('Quantity lost')}
      <label>Reason <span class="muted">(optional)</span><input name="note" placeholder="e.g. Leaked in delivery"></label>`],
  };
  const [action, button, fields] = forms[view.record];
  if (!data.stock.items.length && view.record !== 'expense') {
    return `${heading('Record')}${segmented('record', RECORD_TYPES, view.record)}
      <div class="panel form-card"><p class="empty">Add a product first, then you can record it here.</p><button type="button" class="primary full" data-add-product>＋ Add your first product</button></div>`;
  }
  return `${heading('Record')}${segmented('record', RECORD_TYPES, view.record)}
    <div class="panel form-card"><form data-action="${action}">${fields}<button class="primary">${button}</button></form></div>`;
}

function pageStock() {
  const s = data.stock;
  const search = val('#stock-search').trim().toLowerCase();
  const rows = s.items.filter((p) => p.name.toLowerCase().includes(search)).map((p) =>
    `<tr><td class="product-cell">${esc(p.name)}</td>
      <td class="num ${p.stock === 0 ? 'negative' : p.low ? 'warning' : ''}"><b>${p.stock}</b> ${p.stock === 0 ? '<span class="badge bad">Out</span>' : p.low ? '<span class="badge warn">Low</span>' : ''}</td>
      <td class="num">${money(p.cost)}</td><td class="num">${money(p.price)}</td>
      <td class="actions">${actionButton('Edit', `data-edit="${p.id}"`)} ${actionButton('Delete', `data-remove="${p.id}"`, 'danger')}</td></tr>`);
  return `${heading('Stock', '<button type="button" class="primary" data-add-product>＋ Add product</button>')}
    <p class="summary">${plural(s.items.length, 'product')} · ${plural(s.units, 'unit')} · worth ${money(s.costValue)} at cost</p>
    <div class="panel card">${s.items.length > 8 ? '<div class="card-head"><input id="stock-search" type="search" placeholder="Search products" aria-label="Search products"></div>' : ''}
      ${table([{ label: 'Product' }, { label: 'In stock', right: true }, { label: 'Cost', right: true }, { label: 'Price', right: true }, { label: '' }], rows, s.items.length ? 'No product matches that.' : 'No products yet. Tap “Add product” to add your first one.')}</div>`;
}

// Customers owe you for credit sales; you owe suppliers for stock bought on credit. One screen drives both.
const LEDGER = {
  customer: {
    list: () => data.customers, noun: 'customer', nouns: 'Customers', topButton: '＋ Record payment', payLabel: 'Record payment',
    summary: (c) => (c.total ? `Customers owe you <b>${money(c.total)}</b>` : 'Nobody owes you anything.'),
    dialog: { eyebrow: 'CUSTOMER PAYMENT', title: 'Record a payment', who: 'Customer', amount: 'Amount received (₦)', action: 'payment', field: 'customer', option: (c) => `${c.name} · owes ${money(c.balance)}`, none: 'Nobody owes you anything right now.' },
    statement: { eyebrow: 'CUSTOMER STATEMENT', endpoint: '/api/customer', owes: (m) => `Owes <b class="warning">${m}</b>`, credit: (m) => `Has a credit of <b>${m}</b>`, settled: 'Fully paid.', charged: 'Charged' },
    removed: (m) => `${m} they owed is removed from your books.`,
    remove: 'removeCustomer', restore: 'restoreCustomer', rename: 'renameCustomer',
  },
  supplier: {
    list: () => data.suppliers, noun: 'supplier', nouns: 'Suppliers', topButton: '＋ Pay a supplier', payLabel: 'Pay',
    summary: (c) => (c.total ? `You owe suppliers <b>${money(c.total)}</b>` : 'You do not owe any supplier.'),
    dialog: { eyebrow: 'SUPPLIER PAYMENT', title: 'Pay a supplier', who: 'Supplier', amount: 'Amount paid (₦)', action: 'supplierPayment', field: 'supplier', option: (c) => `${c.name} · you owe ${money(c.balance)}`, none: 'You do not owe any supplier right now.' },
    statement: { eyebrow: 'SUPPLIER STATEMENT', endpoint: '/api/supplier', owes: (m) => `You owe <b class="warning">${m}</b>`, credit: (m) => `You have a credit of <b>${m}</b>`, settled: 'Fully paid.', charged: 'Billed' },
    removed: (m) => `${m} you owed is removed from your books.`,
    remove: 'removeSupplier', restore: 'restoreSupplier', rename: 'renameSupplier',
  },
};

function pagePeople() {
  const kind = view.people;
  const L = LEDGER[kind];
  const c = L.list();
  const search = val('#people-search').trim().toLowerCase();
  const settled = $('#people-settled')?.checked;
  const rows = c.list.filter((p) => p.name.toLowerCase().includes(search) && (settled || p.balance > 0)).map((p) => {
    const name = esc(`${kind}:${p.name}`);
    const since = p.balance <= 0 ? '—' : p.daysOwing > 30 ? `<span class="negative">${p.daysOwing} days</span>` : p.daysOwing ? `${p.daysOwing} days` : 'Today';
    return `<tr><td class="product-cell">${esc(p.name)}</td><td class="num ${p.balance > 0 ? 'warning' : ''}"><b>${money(p.balance)}</b></td><td>${since}</td>
      <td class="actions">${actionButton('Statement', `data-statement="${name}"`)} ${p.balance > 0 ? actionButton(L.payLabel, `data-pay="${name}"`, 'green') : ''}</td></tr>`;
  });
  const late = c.overdue ? ` · <span class="negative">${money(c.overdue)} is over 30 days late</span>` : '';
  const tools = [c.list.length > 8 ? '<input id="people-search" type="search" placeholder="Search" aria-label="Search">' : '',
    c.list.some((p) => p.balance <= 0) ? '<label class="check inline"><input type="checkbox" id="people-settled"> Show paid up</label>' : ''].join('');
  return `${heading('People', `<button type="button" class="primary" data-pay-new="${kind}">${L.topButton}</button>`)}
    ${segmented('people', [['customer', 'Customers'], ['supplier', 'Suppliers']], kind)}
    <p class="summary">${L.summary(c)}${late}</p>
    <div class="panel card">${tools ? `<div class="card-head">${tools}</div>` : ''}
      ${table([{ label: 'Name' }, { label: 'Owes', right: true }, { label: 'Open for' }, { label: '' }], rows, c.list.length ? 'Everyone is paid up.' : `No ${L.noun}s yet. Put a name on a sale or stock purchase and they show up here.`)}</div>`;
}

function reportPnl() {
  const r = data.pnl;
  const pct = (v) => (v === null ? '' : ` <span class="muted">${(v * 100).toFixed(1)}% of sales</span>`);
  const line = (label, amount, cls = '') => `<tr class="${cls}"><td>${label}</td><td class="num">${amount}</td></tr>`;
  const minus = (kobo) => (kobo ? `−${money(kobo)}` : money(0));
  const productRows = r.products.map((p) =>
    `<tr><td class="product-cell">${esc(p.name)}</td><td class="num">${p.qty}</td><td class="num">${money(p.revenue)}</td><td class="num ${p.profit < 0 ? 'negative' : ''}"><b>${money(p.profit)}</b></td></tr>`);
  return `<p class="summary">${r.from === r.to ? esc(r.from) : `${esc(r.from)} to ${esc(r.to)}`}</p>
    <div class="panel card"><h2>Sales and profit</h2>${trendChart('pnl', [{ field: 'revenue', name: 'Sales', color: COLORS.sales }, { field: 'profit', name: 'Profit', color: COLORS.profit }], { height: 240, summary: `Sales ${money(r.revenue)}, profit ${money(r.netProfit)}` })}
      ${data.trend.widened ? '<p class="muted small">The chart shows the last 7 days.</p>' : ''}
      <details class="more" id="pnl-numbers"><summary>Show the numbers</summary>${table([{ label: data.trend.unit === 'month' ? 'Month' : 'Day' }, { label: 'Sales', right: true }, { label: 'Profit', right: true }], data.trend.points.filter((p) => p.revenue || p.profit).map((p) => `<tr><td>${dateText(p.key, data.trend.unit === 'month' ? { month: 'long', year: 'numeric' } : { day: 'numeric', month: 'short' })}</td><td class="num">${money(p.revenue)}</td><td class="num">${money(p.profit)}</td></tr>`), 'Nothing recorded in this period.')}</details></div>
    <div class="panel card"><table class="statement"><tbody>
      ${line('Sales', money(r.revenue), 'total')}
      ${line('Cost of the goods sold', minus(r.costOfSales))}
      ${line('Gross profit', money(r.grossProfit), 'total')}
      ${line('Expenses', minus(r.expenses))}
      ${r.expenseGroups.map((g) => line(`${esc(g.note)}${g.count > 1 ? ` <span class="muted">×${g.count}</span>` : ''}`, money(g.amount), 'sub')).join('')}
      ${line('Lost or damaged stock', minus(r.damaged))}
      ${line(`Profit${pct(r.netMargin)}`, `<span class="${r.netProfit < 0 ? 'negative' : 'positive'}">${money(r.netProfit)}</span>`, 'total big')}
    </tbody></table></div>
    <div class="panel card"><h2>By product</h2>${table([{ label: 'Product' }, { label: 'Sold', right: true }, { label: 'Sales', right: true }, { label: 'Profit', right: true }], productRows, 'No sales in this period.')}</div>`;
}

function reportForecast() {
  const p = data.projections;
  const expected = p.items.reduce((sum, item) => sum + item.forecastRevenue, 0);
  const rows = p.items.map((item) =>
    `<tr><td class="product-cell">${esc(item.name)}</td><td class="num">${item.stock}</td>
      <td class="num">${item.daysOfStock === null ? '—' : `${Math.round(item.daysOfStock)} days`}</td>
      <td class="num">${item.reorderQty ? `<b>${item.reorderQty}</b>` : '—'}</td><td>${statusBadge(item.status)}</td></tr>`);
  return `<p class="summary">${expected ? `At your recent pace, expect about <b>${money(expected)}</b> in sales over the next ${p.horizonDays} days.` : 'Record some sales and a forecast appears here.'}</p>
    <div class="panel card">${table([{ label: 'Product' }, { label: 'In stock', right: true }, { label: 'Will last', right: true }, { label: 'Order', right: true }, { label: '' }], rows, 'Add products to see a forecast.')}</div>`;
}

const pct0 = (v) => `${Math.round(v * 100)}%`;
const monthName = (ym) => new Date(`${ym}-15T12:00:00Z`).toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });

function reportProducts() {
  const p = data.performance;
  const rows = p.items.map((i) => {
    const trend = i.change === null ? (i.units ? '<span class="muted">new</span>' : '—') : `<span class="${i.change < 0 ? 'negative' : 'positive'}">${i.change > 0 ? '+' : ''}${pct0(i.change)}</span>`;
    const tags = i.tags.map((t) => `<span class="badge ${t.kind}">${esc(t.label)}</span>`).join(' ');
    return `<tr><td class="product-cell">${esc(i.name)}</td><td class="num">${i.units}</td><td class="num">${trend}</td><td class="num">${money(i.profit)}</td>
      <td class="num">${i.margin === null ? '—' : pct0(i.margin)}</td><td class="wrap">${tags}</td></tr>`;
  });
  const notes = p.insights.length ? `<div class="panel card insights"><h2>What stands out</h2><ul>${p.insights.map((t) => `<li>${esc(t)}</li>`).join('')}</ul></div>` : '';
  return `<p class="summary">The last ${p.windowDays} days, compared with the ${p.windowDays} days before.</p>${notes}
    <div class="panel card">${table([{ label: 'Product' }, { label: 'Sold', right: true }, { label: 'Change', right: true }, { label: 'Profit', right: true }, { label: 'Margin', right: true }, { label: '' }], rows, 'Add products and record sales to see how each one performs.')}</div>`;
}

function reportGoal() {
  const g = data.goal;
  const form = `<div class="panel form-card"><form data-action="setTarget">
      <label>${g.target ? 'Change your monthly profit target (₦)' : 'How much profit do you want to make each month? (₦)'}<input name="amount" inputmode="decimal" placeholder="e.g. 500000" ${g.target ? '' : 'required'}></label>
      <button class="primary">${g.target ? 'Update target' : 'Set target'}</button>${g.target ? '<p class="muted small">Leave it empty and save to remove the target.</p>' : ''}</form></div>`;
  if (!g.target) return `<p class="summary">Set a monthly profit target and this page shows whether you are on track and what to sell to reach it.</p>${form}`;
  const done = goalDone(g);
  const verdict = g.reached ? `<b class="positive">Target reached.</b> You have made ${money(g.soFar)} this month.`
    : g.onTrack ? `<b class="positive">On track.</b> At your recent pace you will finish ${monthName(g.month)} with about ${money(g.projected)}.`
    : `<b class="warning">Behind pace.</b> At your recent pace you will finish ${monthName(g.month)} with about ${money(g.projected)}, ${money(g.target - g.projected)} short.`;
  const rows = g.plan.map((i) => `<tr><td class="product-cell">${esc(i.name)}</td><td class="num"><b>${i.units}</b></td><td class="num">${i.perDay} a day</td><td class="num muted">${i.nowPerDay} a day now</td><td class="num">${money(i.revenue)}</td></tr>`);
  const needNow = g.plan.reduce((n, i) => n + i.perDay, 0), pacedNow = g.plan.reduce((n, i) => n + i.nowPerDay, 0);
  const stretch = pacedNow && needNow / pacedNow >= 1.5 ? ` That is about <b>${(needNow / pacedNow).toFixed(1)}×</b> what you sell now, so it may need a bigger push or a price change.` : '';
  const plan = g.reached ? '' : g.plan.length
    ? `<div class="panel card"><h2>What it takes</h2><p class="muted">To make ${money(g.remaining)} more in the ${g.daysLeft ? plural(g.daysLeft, 'day') : 'day'} left, keeping your usual mix of products, you need about ${money(g.neededRevenue)} in sales.${stretch}</p>
      ${table([{ label: 'Product' }, { label: 'Sell', right: true }, { label: 'Pace', right: true }, { label: '', right: true }, { label: 'Sales', right: true }], rows, '')}</div>`
    : '<div class="panel card"><p class="empty">Record some sales and this shows what you need to sell.</p></div>';
  return `<div class="panel card goal"><div class="goal-top"><div><span class="muted">${monthName(g.month)} profit</span><strong>${money(g.soFar)}</strong></div><div class="num"><span class="muted">Target</span><strong>${money(g.target)}</strong></div></div>
      <div class="meter" role="img" aria-label="${done}% of target"><i style="width:${done}%"></i></div>
      <p>${verdict} <span class="muted">${g.daysLeft ? `${plural(g.daysLeft, 'day')} left.` : 'Last day of the month.'}</span></p>${goalChart()}</div>${plan}${form}`;
}

function pageReports() {
  const body = { pnl: reportPnl, products: reportProducts, goal: reportGoal, forecast: reportForecast }[view.reports]();
  return `${heading('Reports')}${segmented('reports', [['pnl', 'Profit & loss'], ['products', 'Products'], ['goal', 'Goal'], ['forecast', 'Forecast']], view.reports)}${body}`;
}

const ACTIVITY_FILTERS = {
  all: [null, 'Everything'], sale: [['sale'], 'Sales'], restock: [['restock', 'opening'], 'Stock in'],
  expense: [['expense'], 'Expenses'], payment: [['payment', 'supplier_payment'], 'Payments'], damage: [['damage'], 'Losses'],
};

function pageActivity() {
  const t = data.trash;
  const tabs = segmented('activity', [['all', 'All activity'], ['deleted', `Deleted${t.count ? ` (${t.count})` : ''}`]], view.activity);
  if (view.activity === 'deleted') return `${heading('Activity')}${tabs}${deletedView()}`;
  const filter = val('#activity-filter') || 'all';
  const types = ACTIVITY_FILTERS[filter][0];
  const rows = data.history.filter((e) => !types || types.includes(e.type)).map((e) =>
    `<tr><td class="date">${esc(e.day)}</td><td class="wrap">${describeEntry(e)}</td><td class="num">${money(e.amount)}</td><td class="actions">${actionButton('Delete', `data-void="${e.id}"`, 'danger')}</td></tr>`);
  const csv = `/api/export.csv?from=${encodeURIComponent(data.summary.from)}&to=${encodeURIComponent(data.summary.to)}`;
  return `${heading('Activity', `<a class="button-link" href="${csv}">Download CSV</a>`)}${tabs}
    <div class="panel card"><div class="card-head"><select id="activity-filter" aria-label="Show">${Object.entries(ACTIVITY_FILTERS).map(([key, [, label]]) => `<option value="${key}">${label}</option>`).join('')}</select></div>
      ${table([{ label: 'Date' }, { label: 'What' }, { label: 'Amount', right: true }, { label: '' }], rows, 'Nothing recorded in this period.')}</div>`;
}

function deletedView() {
  const t = data.trash;
  const when = (ts) => new Date(ts).toLocaleString('en-NG', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  const items = [
    ...t.records.map((e) => ({ at: e.deletedAt, left: e.daysLeft, kind: 'record', key: String(e.id), what: describeEntry(e) })),
    ...t.products.map((p) => ({ at: p.deletedAt, left: p.daysLeft, kind: 'product', key: String(p.id), what: `Product: <b>${esc(p.name)}</b>` })),
    ...t.customers.map((c) => ({ at: c.deletedAt, left: c.daysLeft, kind: 'customer', key: c.name, what: `Customer: <b>${esc(c.name)}</b>${c.balance ? ` <span class="muted">(owed ${money(c.balance)})</span>` : ''}` })),
    ...t.suppliers.map((c) => ({ at: c.deletedAt, left: c.daysLeft, kind: 'supplier', key: c.name, what: `Supplier: <b>${esc(c.name)}</b>${c.balance ? ` <span class="muted">(you owed ${money(c.balance)})</span>` : ''}` })),
  ].sort((a, b) => b.at.localeCompare(a.at));
  const rows = items.map((i) =>
    `<tr><td class="wrap">${i.what}</td><td>${when(i.at)}</td><td><span class="badge ${i.left <= 1 ? 'bad' : i.left <= 2 ? 'warn' : ''}">${i.left <= 1 ? 'Less than a day' : `${i.left} days left`}</span></td>
      <td class="actions">${actionButton('Restore', `data-restore="${i.kind}:${esc(i.key)}"`, 'green')}</td></tr>`);
  return `<p class="summary">Deleted things are kept for ${t.retentionDays} days, then erased for good.</p>
    <div class="panel card">${table([{ label: 'What' }, { label: 'Deleted' }, { label: 'Time left' }, { label: '' }], rows, 'Nothing has been deleted.')}</div>`;
}

const PAGES = { home: pageHome, record: pageRecord, stock: pageStock, people: pagePeople, reports: pageReports, activity: pageActivity };

function drawNav() {
  $('#tabs').innerHTML = Object.entries(NAV).map(([id, [label, svg]]) =>
    `<button type="button" data-tab="${id}" class="${id === tab ? 'on' : ''}" ${id === tab ? 'aria-current="page"' : ''}><span class="nav-icon">${svg}</span>${label}</button>`).join('');
}

function drawFilters() {
  $('#filters').hidden = !(tab === 'home' || (tab === 'reports' && view.reports === 'pnl') || (tab === 'activity' && view.activity === 'all'));
  $('.date-range').hidden = preset !== 'custom';
  document.querySelectorAll('[data-p]').forEach((button) => button.classList.toggle('on', button.dataset.p === preset));
}

function draw() {
  drawNav();
  drawFilters();
  $('#page').innerHTML = PAGES[tab]();
  labelTables($('#page'));
  drawCharts();
  $('#customer-names').innerHTML = data.customers.list.map((c) => `<option value="${esc(c.name)}">`).join('');
  $('#supplier-names').innerHTML = data.suppliers.list.map((c) => `<option value="${esc(c.name)}">`).join('');
  renderNotifications();
}

function goTo(spec) {
  if (!data) return;
  const [next, sub] = spec.split(':');
  tab = next;
  if (sub) view[next] = sub;
  toggleNotifications(false);
  render();
  animateIn();
  window.scrollTo(0, 0);
}

// ---- Saving things --------------------------------------------------------
const SAVED = { addProduct: 'Product added', sell: 'Sale recorded', restock: 'Stock received', damage: 'Loss recorded', expense: 'Expense recorded', payment: 'Payment recorded', supplierPayment: 'Payment recorded', setTarget: 'Target saved' };

// A short second line for the toast, e.g. "4 × Eva 75cl · Ada Stores"
function describe(action, values) {
  const product = data.stock.items.find((item) => item.id === Number(values.productId))?.name;
  const who = values.customer || values.supplier ? ` · ${values.customer || values.supplier}` : '';
  if (action === 'sell' || action === 'restock' || action === 'damage') return `${values.qty} × ${product ?? 'product'}${who}`;
  if (action === 'payment') return values.customer;
  if (action === 'supplierPayment') return values.supplier;
  if (action === 'expense') return values.note;
  if (action === 'addProduct') return values.name;
  if (action === 'setTarget') return values.amount ? 'Monthly profit target' : 'Target removed';
  return '';
}

async function send(action, values, form, { message = SAVED[action] ?? 'Saved', detail = describe(action, values), undo } = {}) {
  try {
    await api('/api/action', { action, ...values });
    form?.reset();
    await load({ quiet: action.startsWith('restore') });
    toast(message, {
      detail,
      action: undo && {
        label: 'Undo',
        run: async () => {
          try {
            await api('/api/action', { action: undo.action, ...undo.values });
            await load({ quiet: true });
            toast(undo.message, { type: 'info' });
          } catch (error) { toast(error.message, { type: 'error' }); }
        },
      },
    });
    return true;
  } catch (error) {
    toast(error.message, { type: 'error' });
    return false;
  }
}

// ---- Deleting: no confirmation, just an Undo toast and a week to change your mind ----
const keptFor = () => `Kept for ${data.trash.retentionDays} days in Activity › Deleted.`;

async function deleteRecord(id) {
  const entry = data.history.find((item) => item.id === Number(id));
  const label = entry ? { sale: 'sale', restock: 'stock', expense: 'expense', damage: 'loss', payment: 'payment', supplier_payment: 'payment', opening: 'starting stock' }[entry.type] : 'record';
  await send('void', { id }, null, { message: `Deleted ${label}`, detail: keptFor(), undo: { action: 'restoreRecord', values: { id }, message: `Restored ${label}` } });
}

async function deleteProduct(id) {
  const product = data.stock.items.find((item) => item.id === Number(id));
  if (!product) return;
  if (product.stock > 0) {
    toast(`${product.name} still has ${product.stock} in stock`, { type: 'warning', detail: 'Sell it or record it as lost first. Added by mistake? Delete its stock record in Activity.' });
    return;
  }
  await send('removeProduct', { productId: id }, null, { message: `Deleted ${product.name}`, detail: `Past sales stay in your reports. ${keptFor()}`, undo: { action: 'restoreProduct', values: { productId: id }, message: `Restored ${product.name}` } });
}

async function deleteParty(kind, name) {
  const L = LEDGER[kind];
  const party = L.list().list.find((item) => item.name === name);
  if (!party) return;
  const detail = party.balance > 0 ? `${L.removed(money(party.balance))} ${keptFor()}` : keptFor();
  await send(L.remove, { name }, null, { message: `Deleted ${party.name}`, detail, undo: { action: L.restore, values: { name }, message: `Restored ${party.name}` } });
}

const RESTORE = {
  record: (key) => ['restoreRecord', { id: key }, 'Restored'],
  product: (key) => ['restoreProduct', { productId: key }, 'Restored'],
  customer: (key) => ['restoreCustomer', { name: key }, 'Restored'],
  supplier: (key) => ['restoreSupplier', { name: key }, 'Restored'],
};

// ---- Dialogs ----------------------------------------------------------------
function openEdit(productId) {
  const product = data.stock.items.find((item) => item.id === Number(productId));
  if (!product) return;
  const form = $('#edit-form');
  form.elements.productId.value = productId;
  form.elements.price.value = (product.price / 100).toFixed(2);
  form.elements.cost.value = (product.cost / 100).toFixed(2);
  form.elements.name.value = product.name;
  $('#edit-dialog').showModal();
}

function openPay(kind, name) {
  const L = LEDGER[kind];
  const owing = L.list().list.filter((party) => party.balance > 0);
  if (!owing.length) { toast(L.dialog.none, { type: 'info' }); return; }
  $('#pay-dialog').dataset.kind = kind;
  $('#pay-eyebrow').textContent = L.dialog.eyebrow;
  $('#pay-title').textContent = L.dialog.title;
  $('#pay-who-label').textContent = L.dialog.who;
  $('#pay-amount-label').textContent = L.dialog.amount;
  $('#pay-who').name = L.dialog.field;
  $('#pay-who').innerHTML = owing.map((party) => `<option value="${esc(party.name)}" ${party.name === name ? 'selected' : ''}>${esc(L.dialog.option(party))}</option>`).join('');
  fillPayAmount();
  $('#pay-dialog').showModal();
  $('#pay-amount').select();
}

// Suggest the full balance; type a smaller amount for a part payment
function fillPayAmount() {
  const L = LEDGER[$('#pay-dialog').dataset.kind || 'customer'];
  const party = L.list().list.find((item) => item.name === $('#pay-who').value);
  $('#pay-amount').value = party ? (party.balance / 100).toFixed(2) : '';
}

async function openStatement(kind, name) {
  const L = LEDGER[kind];
  try {
    const statement = await api(`${L.statement.endpoint}?name=${encodeURIComponent(name)}`);
    const dialog = $('#statement-dialog');
    dialog.dataset.kind = kind;
    dialog.dataset.name = statement.name;
    $('#statement-eyebrow').textContent = L.statement.eyebrow;
    $('#statement-title').textContent = statement.name;
    $('#statement-balance').innerHTML = statement.balance > 0 ? L.statement.owes(money(statement.balance))
      : statement.balance < 0 ? L.statement.credit(money(-statement.balance)) : L.statement.settled;
    const rows = statement.lines.map((line) =>
      `<tr><td>${esc(line.day)}</td><td class="wrap">${line.kind === 'payment' ? `<span class="badge good">Payment</span> ${esc(line.text)}` : esc(line.text)}</td>
        <td class="num">${line.charge ? money(line.charge) : '—'}</td><td class="num">${line.payment ? money(line.payment) : '—'}</td>
        <td class="num ${line.balance > 0 ? 'warning' : ''}"><b>${money(line.balance)}</b></td></tr>`);
    $('#statement-body').innerHTML = table([{ label: 'Date' }, { label: 'Details' }, { label: L.statement.charged, right: true }, { label: 'Paid', right: true }, { label: 'Balance', right: true }], rows, 'Nothing recorded yet.');
    labelTables($('#statement-body'));
    $('#statement-delete').textContent = `Delete ${L.noun}`;
    dialog.showModal();
  } catch (error) { toast(error.message, { type: 'error' }); }
}

// ---- Events ----------------------------------------------------------------
document.addEventListener('submit', async (event) => {
  const form = event.target;
  if (form.id === 'login') {
    event.preventDefault();
    form.classList.remove('shake');
    try {
      await withBusy(form.querySelector('button.primary'), 'Signing in…', () => api('/api/login', { password: $('#pw').value }));
    } catch (error) {
      toast(error.message, { type: 'error' });
      form.classList.add('shake');
      $('#pw').select();
      return;
    }
    $('#pw').value = '';
    $('#toasts').replaceChildren(); // an earlier "Wrong password" no longer matters
    await openDashboard();
    return;
  }
  if (form.id === 'pay-form') {
    event.preventDefault();
    if (event.submitter?.value === 'cancel') { $('#pay-dialog').close(); return; }
    const saved = await withBusy(form.querySelector('.primary'), 'Saving…', () => send(LEDGER[$('#pay-dialog').dataset.kind || 'customer'].dialog.action, Object.fromEntries(new FormData(form))));
    if (saved) $('#pay-dialog').close();
    return;
  }
  if (form.id === 'rename-form') {
    event.preventDefault();
    const dialog = $('#rename-dialog');
    if (event.submitter?.value === 'cancel') { dialog.close(); return; }
    const L = LEDGER[dialog.dataset.kind];
    const name = dialog.dataset.name;
    const to = $('#rename-to').value.trim().replace(/\s+/g, ' ');
    if (to === name) { dialog.close(); return; }
    const saved = await withBusy(form.querySelector('.primary'), 'Saving…', () => send(L.rename, { name, to }, null, { message: `Renamed to ${to}`, detail: `Was ${name}`, undo: { action: L.rename, values: { name: to, to: name }, message: `Name changed back to ${name}` } }));
    if (saved) dialog.close();
    return;
  }
  if (form.id === 'edit-form') {
    event.preventDefault();
    if (event.submitter?.value === 'cancel') { $('#edit-dialog').close(); return; }
    const values = Object.fromEntries(new FormData(form));
    const product = data.stock.items.find((item) => item.id === Number(values.productId));
    const changes = {}; // send only what was changed
    const name = values.name.trim().replace(/\s+/g, ' ');
    if (name !== product.name) changes.name = name;
    for (const field of ['price', 'cost']) {
      if (Math.round(Number(values[field].replace(/[₦,\s]/g, '')) * 100) !== product[field]) changes[field] = values[field];
    }
    if (!Object.keys(changes).length) { $('#edit-dialog').close(); return; }
    const saved = await withBusy(form.querySelector('.primary'), 'Saving…', () => send('editProduct', { productId: values.productId, ...changes }, null,
      { message: 'Product updated', detail: changes.name ? `${product.name} is now ${name}` : product.name }));
    if (saved) $('#edit-dialog').close();
    return;
  }
  if (!form.matches('[data-action]')) return;
  event.preventDefault();
  if (event.submitter?.value === 'cancel') { form.closest('dialog').close(); return; }
  const values = Object.fromEntries(new FormData(form));
  const saved = await withBusy(form.querySelector('button.primary'), 'Saving…', () => send(form.dataset.action, values, form));
  if (saved && form.id === 'product-form') {
    $('#product-dialog').close();
    // Added while recording something: choose the new product there
    const select = $('#page [name="productId"]');
    if (select) select.value = String(Math.max(...data.stock.items.map((p) => p.id)));
  }
});

document.addEventListener('click', (event) => {
  if (!event.target.closest('#notif-panel, #bell')) toggleNotifications(false);
  const button = event.target.closest('button');
  if (!button) return;
  const d = button.dataset;
  if (button.id === 'bell') {
    toggleNotifications();
  } else if (button.id === 'statement-rename') {
    const dialog = $('#statement-dialog');
    const rename = $('#rename-dialog');
    rename.dataset.kind = dialog.dataset.kind;
    rename.dataset.name = dialog.dataset.name;
    $('#rename-eyebrow').textContent = dialog.dataset.kind === 'customer' ? 'CUSTOMER' : 'SUPPLIER';
    $('#rename-to').value = dialog.dataset.name;
    dialog.close();
    rename.showModal();
    $('#rename-to').select();
  } else if (button.id === 'statement-delete') {
    const dialog = $('#statement-dialog');
    withBusy(button, 'Deleting…', () => deleteParty(dialog.dataset.kind, dialog.dataset.name)).then(() => dialog.close());
  } else if ('clearFeed' in d) {
    feed.length = 0;
    renderNotifications();
  } else if (d.tab || d.go) {
    goTo(d.tab || d.go);
  } else if (d.seg) {
    const [group, value] = splitKey(d.seg);
    view[group] = value;
    if (group === 'people') { if ($('#people-search')) $('#people-search').value = ''; if ($('#people-settled')) $('#people-settled').checked = false; }
    render();
    animateIn();
  } else if (d.p) {
    preset = d.p;
    if (preset === 'custom') render();
    else changePeriod();
  } else if ('retry' in d) {
    openDashboard();
  } else if (d.restore) {
    const [kind, key] = splitKey(d.restore);
    const [action, values, message] = RESTORE[kind](key);
    withBusy(button, null, () => send(action, values, null, { message, detail: '' }));
  } else if (d.payNew) {
    openPay(d.payNew);
  } else if (d.pay) {
    const [kind, name] = splitKey(d.pay);
    openPay(kind, name);
  } else if (d.statement) {
    const [kind, name] = splitKey(d.statement);
    withBusy(button, null, () => openStatement(kind, name));
  } else if (d.edit) {
    openEdit(d.edit);
  } else if (d.remove) {
    withBusy(button, null, () => deleteProduct(d.remove));
  } else if (d.void) {
    withBusy(button, null, () => deleteRecord(d.void));
  } else if ('addProduct' in d) {
    $('#product-dialog').showModal();
    $('#product-form [name="name"]').focus();
  }
});

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') toggleNotifications(false);
});

document.addEventListener('input', (event) => {
  if (['stock-search', 'people-search'].includes(event.target.id)) render();
});

document.addEventListener('change', (event) => {
  const target = event.target;
  if (target.name === 'credit') syncCredit(target.form);
  else if (target.id === 'pay-who') fillPayAmount();
  else if (['activity-filter', 'people-settled'].includes(target.id)) render();
  else if (target.id === 'from' || target.id === 'to') {
    preset = 'custom';
    changePeriod();
  }
});

// After signing in: show the shape of the page straight away, then fill it
async function openDashboard() {
  showSkeleton();
  try { await load({ animate: true }); }
  catch (error) {
    if ($('#app').hidden) return; // sent back to the login form
    $('#page').innerHTML = `<div class="panel card"><p class="empty">${esc(error.message)}<br><br><button type="button" class="primary" data-retry>Try again</button></p></div>`;
  }
}

load().catch((error) => {
  if (!$('#login').hidden) return; // not signed in
  show('login');
  toast(error.message, { type: 'error' });
});
setInterval(() => {
  if (data && !$('#app').hidden && !document.hidden && !working && !inFlight) load({ silent: true }).catch(() => {}); // try again in a minute
}, 60_000);
