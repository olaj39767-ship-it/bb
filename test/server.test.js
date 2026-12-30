const test = require('node:test');
const assert = require('node:assert/strict');
const { startMongo, stopMongo, open } = require('./mongo');
const { createServer } = require('../src/server');

test.before(startMongo);
test.after(stopMongo);

test('dashboard API requires login, records actions and exports', async (t) => {
  const inv = await open();
  const app = createServer({ inv, config: { password: 'secret-pass', companyName: 'T' } });
  const server = app.listen(0);
  t.after(() => server.close());
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  let cookie = '';
  const call = (url, body) => fetch(base + url, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', cookie }, body: body && JSON.stringify(body) });

  assert.equal((await call('/api/state')).status, 401);
  assert.equal((await call('/api/login', { password: 'nope' })).status, 401);
  cookie = (await call('/api/login', { password: 'secret-pass' })).headers.get('set-cookie').split(';')[0];
  assert.equal((await call('/api/action', { action: 'addProduct', name: '=Eva', cost: '100', price: '200', qty: '5' })).status, 200);
  assert.equal((await call('/api/action', { action: 'sell', productId: 1, qty: '9' })).status, 400);
  assert.equal((await call('/api/action', { action: 'sell', productId: 1, qty: '2', customer: 'Odunbaku' })).status, 200);
  assert.equal((await call('/api/action', { action: 'sell', productId: 1, qty: '1', paid: '0' })).status, 400); // credit needs a name
  assert.equal((await call('/api/action', { action: 'sell', productId: 1, qty: '1', paid: '0', customer: 'Ada Stores' })).status, 200);
  assert.equal((await call('/api/action', { action: 'payment', customer: 'ada stores', amount: '500' })).status, 400); // more than owed
  assert.equal((await call('/api/action', { action: 'payment', customer: 'ada stores', amount: '150' })).status, 200);
  assert.equal((await call('/api/customer?name=Ada%20Stores')).status, 200);
  assert.equal((await call('/api/customer?name=Nobody')).status, 404);
  assert.equal((await call('/api/action', { action: 'toString' })).status, 400);
  // delete -> trash -> restore through the API
  assert.equal((await call('/api/action', { action: 'void', id: 1 })).status, 400); // opening stock can't go: it was already sold
  assert.equal((await call('/api/action', { action: 'payment', customer: 'ada stores', amount: '50' })).status, 200);
  assert.equal((await call('/api/action', { action: 'void', id: 5 })).status, 200);
  let trashed = (await (await call('/api/state')).json()).trash;
  assert.equal(trashed.records.length, 1);
  assert.equal((await call('/api/action', { action: 'restoreRecord', id: 5 })).status, 200);
  assert.equal((await call('/api/action', { action: 'restoreRecord', id: 5 })).status, 400);
  assert.equal((await call('/api/action', { action: 'removeCustomer', name: 'Ada Stores' })).status, 200);
  assert.equal((await (await call('/api/state')).json()).customers.total, 0);
  assert.equal((await call('/api/action', { action: 'restoreCustomer', name: 'Ada Stores' })).status, 200);
  assert.equal((await call('/api/action', { action: 'removeProduct', productId: 1 })).status, 400); // still has stock
  // supplier credit through the API
  assert.equal((await call('/api/action', { action: 'restock', productId: 1, qty: '4', paid: '0' })).status, 400); // credit needs a supplier
  assert.equal((await call('/api/action', { action: 'restock', productId: 1, qty: '4', paid: '100', supplier: 'Eva Depot' })).status, 200); // 400 bill, 100 paid
  assert.equal((await call('/api/action', { action: 'supplierPayment', supplier: 'eva depot', amount: '999' })).status, 400); // more than owed
  assert.equal((await call('/api/action', { action: 'supplierPayment', supplier: 'eva depot', amount: '100' })).status, 200);
  assert.equal((await call('/api/supplier?name=Eva%20Depot')).status, 200);
  assert.equal((await call('/api/supplier?name=Nobody')).status, 404);
  let st = await (await call('/api/state')).json();
  assert.equal(st.suppliers.total, 20000); // 40,000 bill - 10,000 paid - 10,000 paid later
  assert.equal((await call('/api/action', { action: 'removeSupplier', name: 'Eva Depot' })).status, 200);
  assert.equal((await (await call('/api/state')).json()).suppliers.total, 0);
  assert.equal((await call('/api/action', { action: 'restoreSupplier', name: 'Eva Depot' })).status, 200);
  const state = await (await call('/api/state')).json();
  assert.equal(state.stock.units, 6); // 5 opening - 3 sold + 4 bought on credit
  assert.equal(state.pnl.revenue, 60000);
  assert.equal(state.pnl.grossProfit, 30000);
  assert.equal(state.customers.total, 0); // Ada paid 150 + 50 of her 200
  assert.equal(state.pnl.previous.revenue, 0);
  assert.equal(state.history.filter((e) => e.type === 'sale').at(-1).customer, 'Odunbaku');
  assert.match(await (await call('/api/export.csv')).text(), /"'=Eva"/);
  // a named period is worked out by the server, so one request is enough
  const { today } = state;
  const period = async (name) => { const { from, to } = (await (await call(`/api/state?period=${name}`)).json()).summary; return [from, to]; };
  assert.deepEqual(await period('year'), [`${today.slice(0, 4)}-01-01`, today]);
  assert.deepEqual(await period('month'), [`${today.slice(0, 8)}01`, today]);
  assert.deepEqual(await period('yesterday'), [state.yesterday, state.yesterday]);
  const [monday] = await period('week');
  assert.equal(new Date(`${monday}T00:00:00Z`).getUTCDay(), 1);
  assert.ok(monday <= today);
});

test('logins work across copies of the app, end when the password changes, and lock after 5 wrong tries', async (t) => {
  const inv = await open();
  const start = async (password) => {
    const server = createServer({ inv, config: { password, companyName: 'T' } }).listen(0);
    t.after(() => server.close());
    await new Promise((r) => server.once('listening', r));
    return `http://127.0.0.1:${server.address().port}`;
  };
  const [one, two, changed] = [await start('secret-pass'), await start('secret-pass'), await start('other-pass')];
  const login = (base, password) => fetch(`${base}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password }) });
  const cookie = (await login(one, 'secret-pass')).headers.get('set-cookie').split(';')[0];
  const state = async (base) => (await fetch(`${base}/api/state`, { headers: { cookie } })).status;
  assert.equal(await state(two), 200);
  assert.equal(await state(changed), 401);
  for (let i = 0; i < 5; i++) assert.equal((await login(i % 2 ? one : two, 'nope')).status, 401);
  assert.equal((await login(one, 'secret-pass')).status, 429);
});
