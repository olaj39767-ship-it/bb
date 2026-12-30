const test = require('node:test');
const assert = require('node:assert/strict');
const { UserError } = require('../src/inventory');
const { startMongo, stopMongo, open } = require('./mongo');

test.before(startMongo);
test.after(stopMongo);

const ME = 'dashboard';

async function setup() {
  let clock = new Date('2026-12-28T12:00:00Z');
  const inv = await open({ now: () => clock });
  const at = (iso) => (clock = new Date(iso));
  const eva = async () => (await inv.find('eva 75cl'))[0];
  return { inv, at, eva };
}
const addEva = async (inv, qty = 50) => inv.addProduct({ name: 'Eva 75cl', cost: 1800, price: 2200, qty }, ME);

test('sales, expenses and damage feed profit and stock', async () => {
  const { inv, eva } = await setup();
  const p = (await addEva(inv));
  (await inv.sell({ productId: p.id, qty: 5 }, ME));
  (await inv.sell({ productId: p.id, qty: 2, price: 2500 }, ME));
  (await inv.expense({ amount: 3000, note: 'fuel' }, ME));
  (await inv.damage({ productId: p.id, qty: 1 }, ME));
  const s = (await inv.summary('2026-12-28', '2026-12-28'));
  assert.equal(s.revenue, 1600000);
  assert.equal(s.grossProfit, 1600000 - 7 * 180000);
  assert.equal(s.netProfit, 1600000 - 7 * 180000 - 300000 - 180000);
  assert.equal((await eva()).stock, 42);
});

test('cannot oversell, and cancelling a sale restores stock', async () => {
  const { inv, eva } = await setup();
  const p = (await addEva(inv, 3));
  await assert.rejects(async () => (await inv.sell({ productId: p.id, qty: 4 }, ME)), /Only 3/);
  const sale = (await inv.sell({ productId: p.id, qty: 3 }, ME));
  assert.equal((await eva()).stock, 0);
  (await inv.voidEntry(sale.id));
  assert.equal((await eva()).stock, 3);
});

test('restock averages cost and cancelling it restores the old cost', async () => {
  const { inv, eva } = await setup();
  const p = (await inv.addProduct({ name: 'Eva 75cl', cost: 1000, price: 2000, qty: 10 }, ME));
  const r = (await inv.restock({ productId: p.id, qty: 10, cost: 2000 }, ME));
  assert.equal((await eva()).cost, 150000);
  (await inv.voidEntry(r.id));
  assert.equal((await eva()).cost, 100000);
});

test('cannot cancel stock that has already been sold', async () => {
  const { inv } = await setup();
  const p = (await inv.addProduct({ name: 'Eva', cost: 1000, price: 2000 }, ME));
  const r = (await inv.restock({ productId: p.id, qty: 5 }, ME));
  (await inv.sell({ productId: p.id, qty: 5 }, ME));
  await assert.rejects(async () => (await inv.voidEntry(r.id)), /already been sold/);
});

test('undo only touches the caller\'s own entries from today', async () => {
  const { inv, eva } = await setup();
  const p = (await addEva(inv, 10));
  await assert.rejects(async () => (await inv.undo('someone-else')), /nothing to undo/);
  (await inv.sell({ productId: p.id, qty: 2 }, ME));
  (await inv.undo(ME));
  assert.equal((await eva()).stock, 10);
});

test('sales can record a customer name', async () => {
  const { inv } = await setup();
  const p = (await addEva(inv));
  (await inv.sell({ productId: p.id, qty: 2, customer: '  Ada   Stores ' }, ME));
  assert.equal((await inv.entries({ from: inv.today(), to: inv.today(), type: 'sale' }))[0].customer, 'Ada Stores');
});

test('product names: ambiguous search and duplicates', async () => {
  const { inv } = await setup();
  (await addEva(inv));
  (await inv.addProduct({ name: 'Eva 150cl', cost: 2000, price: 2600, qty: 5 }, ME));
  assert.equal((await inv.find('eva')).length, 2);
  assert.equal((await inv.find('eva 150cl')).length, 1);
  await assert.rejects(async () => (await inv.addProduct({ name: 'eva 75CL', cost: 1, price: 2 }, ME)), /already exists/);
  await assert.rejects(async () => (await inv.addProduct({ name: '123', cost: 1, price: 2 }, ME)), /needs some letters/);
});

test('bad input never records anything', async () => {
  const { inv } = await setup();
  const p = (await addEva(inv, 10));
  for (const fn of [
    async () => (await inv.sell({ productId: p.id, qty: 0 }, ME)),
    async () => (await inv.sell({ productId: p.id, qty: 1.5 }, ME)),
    async () => (await inv.sell({ productId: p.id, qty: 1, price: -5 }, ME)),
    async () => (await inv.expense({ amount: NaN, note: 'fuel' }, ME)),
    async () => (await inv.expense({ amount: 100, note: '' }, ME)),
    async () => (await inv.setPrice(p.id, 'name', 5)),
  ]) await assert.rejects(fn, UserError);
  assert.equal((await inv.entries({ from: '2000-01-01', to: '2100-01-01' })).length, 1); // only the opening stock
});

test('summaries use local (Lagos) dates', async () => {
  const { inv, at } = await setup();
  const p = (await addEva(inv, 10));
  at('2026-12-01T10:00:00Z'); (await inv.sell({ productId: p.id, qty: 1 }, ME));
  at('2026-12-27T23:30:00Z'); (await inv.sell({ productId: p.id, qty: 2 }, ME)); // already the 28th in Lagos
  at('2026-12-28T12:00:00Z');
  assert.equal((await inv.summary('2026-12-28', '2026-12-28')).unitsSold, 2);
  assert.equal((await inv.summary('2026-12-01', '2026-12-28')).unitsSold, 3);
});

test('projections forecast demand and suggest reorders', async () => {
  const { inv } = await setup();
  const p = (await addEva(inv, 40));
  (await inv.sell({ productId: p.id, qty: 30 }, ME)); // 1 unit/day over 30 days, 10 left
  const item = (await inv.projections()).items[0];
  assert.equal(item.dailyUnits, 1);
  assert.equal(item.forecastUnits, 30);
  assert.equal(item.reorderQty, 4); // 14 days of cover less 10 on hand
  assert.equal(item.status, 'reorder');
  await assert.rejects(async () => (await inv.projections({ horizonDays: 0 })), /between 1 and 365/);
});

test('profit and loss totals, per-product profit and previous-period comparison', async () => {
  const { inv, at } = await setup();
  const p = (await addEva(inv, 100));
  at('2026-12-27T12:00:00Z'); // previous 1-day period
  (await inv.sell({ productId: p.id, qty: 10 }, ME));
  (await inv.expense({ amount: 1000, note: 'Fuel' }, ME));
  at('2026-12-28T12:00:00Z');
  (await inv.sell({ productId: p.id, qty: 5 }, ME));
  (await inv.sell({ productId: p.id, qty: 5, price: 2000 }, ME));
  (await inv.expense({ amount: 3000, note: 'fuel' }, ME));
  (await inv.expense({ amount: 500, note: 'Airtime' }, ME));
  (await inv.damage({ productId: p.id, qty: 1 }, ME));
  const r = (await inv.profitLoss('2026-12-28', '2026-12-28'));
  assert.equal(r.revenue, 2100000);
  assert.equal(r.costOfSales, 10 * 180000);
  assert.equal(r.grossProfit, 300000);
  assert.equal(r.expenses, 350000);
  assert.equal(r.damaged, 180000);
  assert.equal(r.netProfit, 300000 - 350000 - 180000);
  assert.equal(r.days, 1);
  assert.deepEqual(r.expenseGroups.map((g) => [g.note, g.count, g.amount]), [['fuel', 1, 300000], ['Airtime', 1, 50000]]);
  assert.equal(r.products[0].profit, 300000);
  assert.equal(r.previous.from, '2026-12-27');
  assert.equal(r.previous.revenue, 2200000);
  assert.equal(r.previous.expenses, 100000);
  // a period with no sales has no margin rather than dividing by zero
  assert.equal((await inv.profitLoss('2026-01-01', '2026-01-02')).grossMargin, null);
});

test('credit sales: balance, payments, overpayment and statement', async () => {
  const { inv } = await setup();
  const p = (await addEva(inv, 50)); // sells 2,200 each
  await assert.rejects(async () => (await inv.sell({ productId: p.id, qty: 2, paid: 1000 }, ME)), /name for a credit sale/);
  await assert.rejects(async () => (await inv.sell({ productId: p.id, qty: 1, customer: 'Ada', paid: 9999 }, ME)), /cannot be more/);
  const sale = (await inv.sell({ productId: p.id, qty: 10, customer: 'Ada Stores', paid: 10000 }, ME)); // 22,000 total
  assert.equal(sale.owed, 1200000);
  (await inv.sell({ productId: p.id, qty: 1, customer: 'Walk in' }, ME)); // paid in full, still listed
  assert.equal((await inv.customers()).total, 1200000);
  assert.equal((await inv.customers()).owingCount, 1);

  await assert.rejects(async () => (await inv.receivePayment({ customer: 'Nobody', amount: 100 }, ME)), /No customer/);
  await assert.rejects(async () => (await inv.receivePayment({ customer: 'Walk in', amount: 100 }, ME)), /does not owe/);
  await assert.rejects(async () => (await inv.receivePayment({ customer: 'ada  STORES', amount: 20000 }, ME)), /only owes ₦12,000/);
  const pay = (await inv.receivePayment({ customer: 'ada  STORES', amount: 5000, note: 'transfer' }, ME));
  assert.equal(pay.customer, 'Ada Stores');
  assert.equal(pay.balance, 700000);

  // payments move cash, not profit: revenue stays the sale total
  const s = (await inv.summary(inv.today(), inv.today()));
  assert.equal(s.revenue, 2200000 + 220000);
  assert.equal(s.creditGiven, 1200000);
  assert.equal(s.cashCollected, 1000000 + 220000 + 500000);

  const st = (await inv.statement('Ada Stores'));
  assert.deepEqual(st.lines.map((l) => [l.kind, l.balance]), [['sale', 1200000], ['payment', 700000]]);
  assert.equal(st.balance, 700000);

  // cancel the payment and the debt comes back; paid-off credit can't be cancelled out from under the payment
  (await inv.receivePayment({ customer: 'Ada Stores', amount: 7000 }, ME));
  await assert.rejects(async () => (await inv.voidEntry(sale.id)), /already paid for it/);
  (await inv.undo(ME)); // the 7,000 payment
  assert.equal((await inv.customers()).total, 700000);
});

test('credit sale aging puts old unpaid sales in older buckets and settles oldest first', async () => {
  const { inv, at } = await setup();
  const p = (await addEva(inv, 50));
  at('2026-10-01T12:00:00Z'); (await inv.sell({ productId: p.id, qty: 1, customer: 'Old Debt', paid: 0 }, ME)); // 2,200 owed, ~88 days
  at('2026-12-10T12:00:00Z'); (await inv.sell({ productId: p.id, qty: 1, customer: 'Old Debt', paid: 0 }, ME)); // 2,200 owed, 18 days
  at('2026-12-28T12:00:00Z');
  let c = (await inv.customers());
  assert.equal(c.aging.d60, 220000);
  assert.equal(c.aging.current, 220000);
  assert.equal(c.overdue, 220000);
  (await inv.receivePayment({ customer: 'Old Debt', amount: 2200 }, ME)); // clears the oldest
  c = (await inv.customers());
  assert.equal(c.aging.d60, 0);
  assert.equal(c.list[0].daysOwing, 18);
});

test('deleted records wait in the trash, can be restored, and are erased after 7 days', async () => {
  const { inv, at, eva } = await setup();
  const p = (await addEva(inv, 10));
  const sale = (await inv.sell({ productId: p.id, qty: 4 }, ME));
  (await inv.voidEntry(sale.id));
  assert.equal((await eva()).stock, 10);
  assert.equal((await inv.trash()).records.length, 1);
  assert.equal((await inv.trash()).records[0].daysLeft, 7);
  // restoring puts the sale (and its effect on stock) back
  (await inv.restoreEntry(sale.id));
  assert.equal((await eva()).stock, 6);
  assert.equal((await inv.trash()).count, 0);
  await assert.rejects(async () => (await inv.restoreEntry(sale.id)), /not in the trash/);

  // can't restore a sale if the stock has since been sold
  (await inv.voidEntry(sale.id));
  (await inv.sell({ productId: p.id, qty: 10 }, ME));
  await assert.rejects(async () => (await inv.restoreEntry(sale.id)), /needs 4 Eva 75cl but only 0/);

  at('2026-12-31T12:00:00Z'); // 3 days after the delete
  assert.equal((await inv.trash()).records[0].daysLeft, 4);
  assert.deepEqual((await inv.purge()), { records: 0, products: 0, customers: 0, suppliers: 0 }); // too early
  at('2027-01-03T12:00:00Z'); // 6 days: still restorable
  assert.equal((await inv.trash()).records[0].daysLeft, 1);
  at('2027-01-04T12:00:00Z'); // 7 days: gone, even before the purge job runs
  assert.equal((await inv.trash()).records.length, 0);
  await assert.rejects(async () => (await inv.restoreEntry(sale.id)), /not in the trash/);
  assert.equal((await inv.purge()).records, 1);
  assert.equal((await inv.entry(sale.id)), null);
});

test('restoring a restock brings back its average cost; restoring a payment checks the balance', async () => {
  const { inv, eva } = await setup();
  const p = (await inv.addProduct({ name: 'Eva 75cl', cost: 1000, price: 2000, qty: 10 }, ME));
  const r = (await inv.restock({ productId: p.id, qty: 10, cost: 2000 }, ME));
  (await inv.voidEntry(r.id));
  assert.equal((await eva()).cost, 100000);
  (await inv.restoreEntry(r.id));
  assert.equal((await eva()).cost, 150000);
  assert.equal((await eva()).stock, 20);

  (await inv.sell({ productId: p.id, qty: 2, customer: 'Ada', paid: 0 }, ME)); // owes 4,000
  const pay = (await inv.receivePayment({ customer: 'Ada', amount: 4000 }, ME));
  (await inv.voidEntry(pay.id));
  assert.equal((await inv.customers()).total, 400000);
  (await inv.receivePayment({ customer: 'Ada', amount: 3000 }, ME)); // now only 1,000 owed
  await assert.rejects(async () => (await inv.restoreEntry(pay.id)), /no longer owes that much/);
});

test('deleting a product needs zero stock, can be undone, and name clashes are caught', async () => {
  const { inv } = await setup();
  const p = (await addEva(inv, 5));
  await assert.rejects(async () => (await inv.removeProduct(p.id)), /still has 5/);
  (await inv.sell({ productId: p.id, qty: 5 }, ME));
  (await inv.removeProduct(p.id));
  assert.equal((await inv.products()).length, 0);
  assert.equal((await inv.trash()).products[0].name, 'Eva 75cl');
  // sales history still names the product in reports
  assert.equal((await inv.summary(inv.today(), inv.today())).products[0].name, 'Eva 75cl');
  const again = (await addEva(inv, 1));
  await assert.rejects(async () => (await inv.restoreProduct(p.id)), /already exists/);
  (await inv.sell({ productId: again.id, qty: 1 }, ME));
  (await inv.removeProduct(again.id));
  const restored = (await inv.restoreProduct(p.id));
  assert.equal(restored.name, 'Eva 75cl');
  await assert.rejects(async () => (await inv.restoreProduct(again.id)), /already exists/); // only one product can hold the name
  assert.equal((await inv.trash()).products.length, 1); // the other copy is still waiting
});

test('purge erases a product with no history but keeps one that has sales', async () => {
  const { inv, at } = await setup();
  const empty = (await inv.addProduct({ name: 'Mistake', cost: 1, price: 2 }, ME));
  const sold = (await addEva(inv, 5));
  (await inv.sell({ productId: sold.id, qty: 5 }, ME));
  (await inv.removeProduct(empty.id));
  (await inv.removeProduct(sold.id));
  at('2027-01-05T12:00:00Z');
  assert.deepEqual((await inv.purge()), { records: 0, products: 1, customers: 0, suppliers: 0 });
  assert.equal((await inv.trash()).products.length, 0);
  assert.equal((await inv.summary('2026-12-28', '2026-12-28')).products[0].name, 'Eva 75cl'); // history still reads correctly
});

test('deleting a customer hides their account, restores cleanly, and starts fresh if they return', async () => {
  const { inv, at } = await setup();
  const p = (await addEva(inv, 50));
  (await inv.sell({ productId: p.id, qty: 10, customer: 'Ada', paid: 0 }, ME)); // owes 22,000
  (await inv.sell({ productId: p.id, qty: 1, customer: 'Bola', paid: 0 }, ME));
  assert.equal((await inv.customers()).total, 2420000);
  const gone = (await inv.removeCustomer('ada'));
  assert.equal(gone.balance, 2200000);
  assert.equal((await inv.customers()).total, 220000);
  assert.deepEqual((await inv.customers()).list.map((c) => c.name), ['Bola']);
  await assert.rejects(async () => (await inv.statement('Ada')), /No customer/);
  assert.equal((await inv.trash()).customers[0].balance, 2200000);
  assert.equal((await inv.summary(inv.today(), inv.today())).revenue, 2420000); // sales stay in profit figures

  (await inv.restoreCustomer('Ada'));
  assert.equal((await inv.customers()).total, 2420000);
  await assert.rejects(async () => (await inv.restoreCustomer('Ada')), /not in the trash/);

  // delete again; a later sale to the same name starts a fresh account
  (await inv.removeCustomer('Ada'));
  (await inv.sell({ productId: p.id, qty: 1, customer: 'Ada', paid: 0 }, ME));
  assert.equal((await inv.customers()).list.find((c) => c.name === 'Ada').balance, 220000);
  assert.equal((await inv.statement('Ada')).lines.length, 1);

  // after a week the old account is erased: the names come off the old records, the sales stay
  at('2027-01-05T12:00:00Z');
  assert.equal((await inv.purge()).customers, 1);
  assert.equal((await inv.trash()).customers.length, 0);
  assert.equal((await inv.entries({ from: '2026-12-01', to: '2027-02-01' })).filter((e) => e.customer === 'Ada').length, 1); // only the new sale
});

test('supplier credit: stock bought on credit creates a payable, payments reduce it, profit is untouched', async () => {
  const { inv, eva } = await setup();
  const p = (await inv.addProduct({ name: 'Eva 75cl', cost: 1000, price: 2000, qty: 10 }, ME));
  await assert.rejects(async () => (await inv.restock({ productId: p.id, qty: 10, paid: 5000 }, ME)), /name for stock bought on credit/);
  await assert.rejects(async () => (await inv.restock({ productId: p.id, qty: 1, supplier: 'Eva Depot', paid: 99999 }, ME)), /cannot be more/);
  const r = (await inv.restock({ productId: p.id, qty: 100, cost: 1200, supplier: 'Eva  Depot', paid: 40000 }, ME)); // 120,000 bill
  assert.equal(r.owed, 8000000);
  assert.equal((await eva()).stock, 110); // stock arrives immediately
  (await inv.restock({ productId: p.id, qty: 1, cost: 1200, supplier: 'Cash Seller' }, ME)); // paid in full, still listed
  assert.equal((await inv.suppliers()).total, 8000000);
  assert.equal((await inv.suppliers()).owingCount, 1);
  assert.equal((await inv.customers()).list.length, 0); // suppliers and customers are separate ledgers

  await assert.rejects(async () => (await inv.paySupplier({ supplier: 'Nobody', amount: 100 }, ME)), /No supplier/);
  await assert.rejects(async () => (await inv.paySupplier({ supplier: 'Cash Seller', amount: 100 }, ME)), /do not owe/);
  await assert.rejects(async () => (await inv.paySupplier({ supplier: 'eva depot', amount: 90000 }, ME)), /only owe Eva Depot ₦80,000/);
  const pay = (await inv.paySupplier({ supplier: 'EVA DEPOT', amount: 30000, note: 'transfer' }, ME));
  assert.equal(pay.supplier, 'Eva  Depot'.replace(/\s+/g, ' '));
  assert.equal(pay.balance, 5000000);

  const st = (await inv.supplierStatement('Eva Depot'));
  assert.deepEqual(st.lines.map((l) => [l.kind, l.balance]), [['restock', 8000000], ['payment', 5000000]]);
  await assert.rejects(async () => (await inv.statement('Eva Depot')), /No customer/);

  // stock bought is not an expense, and paying a bill moves cash only
  const s = (await inv.summary(inv.today(), inv.today()));
  assert.equal(s.expenses, 0);
  assert.equal(s.netProfit, 0);
  assert.equal(s.stockOnCredit, 8000000);
  assert.equal(s.paidForStock, 4000000 + 120000 + 3000000); // paid at purchase + the later payment; opening stock is not a purchase
});

test('supplier bills: cannot delete one that is paid off, payments restore only up to the balance, aging works', async () => {
  const { inv, at } = await setup();
  const p = (await inv.addProduct({ name: 'Eva 75cl', cost: 1000, price: 2000, qty: 1 }, ME));
  at('2026-10-01T12:00:00Z'); const old = (await inv.restock({ productId: p.id, qty: 10, cost: 1000, supplier: 'Slow Pay', paid: 0 }, ME)); // 10,000, ~88 days
  at('2026-12-20T12:00:00Z'); (await inv.restock({ productId: p.id, qty: 5, cost: 1000, supplier: 'Slow Pay', paid: 0 }, ME)); // 5,000, 8 days
  at('2026-12-28T12:00:00Z');
  let s = (await inv.suppliers());
  assert.equal(s.aging.d60, 1000000);
  assert.equal(s.aging.current, 500000);
  assert.equal(s.overdue, 1000000);
  assert.equal(s.list[0].daysOwing, 88);

  const pay = (await inv.paySupplier({ supplier: 'Slow Pay', amount: 10000 }, ME)); // settles the oldest bill first
  s = (await inv.suppliers());
  assert.equal(s.aging.d60, 0);
  assert.equal(s.list[0].daysOwing, 8);
  await assert.rejects(async () => (await inv.voidEntry(old.id)), /already paid Slow Pay for it/);

  (await inv.voidEntry(pay.id));
  assert.equal((await inv.suppliers()).total, 1500000);
  (await inv.paySupplier({ supplier: 'Slow Pay', amount: 14000 }, ME)); // now only 1,000 would be left
  await assert.rejects(async () => (await inv.restoreEntry(pay.id)), /no longer owe Slow Pay that much/);
});

test('deleting a supplier hides the account, restores, and is erased after 7 days', async () => {
  const { inv, at } = await setup();
  const p = (await inv.addProduct({ name: 'Eva 75cl', cost: 1000, price: 2000, qty: 1 }, ME));
  (await inv.restock({ productId: p.id, qty: 5, supplier: 'Depot', paid: 0 }, ME));
  (await inv.restock({ productId: p.id, qty: 1, supplier: 'Other', paid: 0 }, ME));
  assert.equal((await inv.removeSupplier('depot')).balance, 500000);
  assert.deepEqual((await inv.suppliers()).list.map((c) => c.name), ['Other']);
  assert.equal((await inv.trash()).suppliers[0].balance, 500000);
  assert.equal((await inv.trash()).count, 1);
  await assert.rejects(async () => (await inv.paySupplier({ supplier: 'Depot', amount: 1 }, ME)), /No supplier/);
  (await inv.restoreSupplier('Depot'));
  assert.equal((await inv.suppliers()).total, 600000);
  await assert.rejects(async () => (await inv.restoreSupplier('Depot')), /not in the trash/);
  (await inv.removeSupplier('Depot'));
  at('2027-01-05T12:00:00Z');
  assert.equal((await inv.purge()).suppliers, 1);
  assert.equal((await inv.entries({ from: '2026-12-01', to: '2027-02-01' })).filter((e) => e.supplier === 'Depot').length, 0);
  assert.equal((await inv.stock()).units, 7); // the stock itself stays
});

test('renaming a customer or supplier keeps the balance, refuses a name already in use, and can fix capitalisation', async () => {
  const { inv, at } = await setup();
  const p = (await addEva(inv, 100));
  (await inv.sell({ productId: p.id, qty: 5, customer: 'ada stores', paid: 0 }, ME));
  (await inv.sell({ productId: p.id, qty: 2, customer: 'Bola', paid: 0 }, ME));
  (await inv.restock({ productId: p.id, qty: 10, supplier: 'Eva Depot', paid: 0 }, ME));
  const renamed = (await inv.renameCustomer('ada stores', 'Ada Stores Ltd'));
  assert.equal(renamed.name, 'Ada Stores Ltd');
  assert.equal((await inv.customers()).list.find((c) => c.name === 'Ada Stores Ltd').balance, 5 * 220000);
  assert.equal((await inv.customers()).list.some((c) => c.name === 'ada stores'), false);
  await assert.rejects(async () => (await inv.renameCustomer('Bola', 'ada stores ltd')), /already have/);
  (await inv.renameCustomer('Bola', 'BOLA')); // only the capitalisation changes
  assert.equal((await inv.customers()).list.find((c) => c.name === 'BOLA').balance, 2 * 220000);
  await assert.rejects(async () => (await inv.renameCustomer('BOLA', '   ')), UserError);
  await assert.rejects(async () => (await inv.renameSupplier('Nobody', 'X')), /No supplier/);
  (await inv.renameSupplier('Eva Depot', 'Eva Depot Ltd'));
  assert.equal((await inv.suppliers()).list[0].name, 'Eva Depot Ltd');
  // payments recorded afterwards use the new name and still settle the account
  (await inv.receivePayment({ customer: 'Ada Stores Ltd', amount: 11000 }, ME));
  assert.equal((await inv.statement('Ada Stores Ltd')).balance, 0);
  // the new name cannot be one that sits in the trash
  (await inv.removeCustomer('BOLA'));
  (await inv.sell({ productId: p.id, qty: 1, customer: 'Chi', paid: 0 }, ME));
  await assert.rejects(async () => (await inv.renameCustomer('Chi', 'Bola')), /Deleted/);
  at('2026-12-28T13:00:00Z');
});

test('monthly goal: progress, projection and the units needed per product', async () => {
  const { inv, at } = await setup();
  const p = (await addEva(inv, 200));
  assert.equal((await inv.goal()).target, 0);
  at('2026-12-10T12:00:00Z'); (await inv.sell({ productId: p.id, qty: 40 }, ME));
  at('2026-12-15T12:00:00Z'); (await inv.expense({ amount: 3000, note: 'diesel' }, ME));
  at('2026-12-20T12:00:00Z'); (await inv.sell({ productId: p.id, qty: 20 }, ME));
  at('2026-12-28T12:00:00Z');
  (await inv.setTarget(50000));
  const g = (await inv.goal());
  assert.equal(g.soFar, 1600000 + 800000 - 300000);
  assert.equal(g.daysLeft, 3);
  assert.equal(g.remaining, 5000000 - 2100000);
  assert.equal(g.projected, 2100000 + (2400000 / 30 - 300000 / 30) * 3);
  assert.equal(g.onTrack, false);
  assert.equal(g.plan[0].name, 'Eva 75cl');
  assert.equal(g.plan[0].units, 74); // (remaining + costs still to come) / profit per unit
  assert.equal(g.plan[0].perDay, 25);
  (await inv.setTarget(1000)); // already beaten
  assert.equal((await inv.goal()).reached, true);
  assert.equal((await inv.goal()).plan.length, 0);
  (await inv.setTarget(0));
  assert.equal((await inv.goal()).target, 0);
});

test('product performance: ranks by profit and flags growing, slowing, thin-margin and idle products', async () => {
  const { inv, at } = await setup();
  const eva = (await addEva(inv, 200));
  const jug = (await inv.addProduct({ name: 'Jug', cost: 1000, price: 1050, qty: 50 }, ME));
  (await inv.addProduct({ name: 'Cap', cost: 50, price: 100, qty: 10 }, ME));
  const big = (await inv.addProduct({ name: 'Dispenser', cost: 9000, price: 12000, qty: 20 }, ME));
  at('2026-11-10T12:00:00Z'); (await inv.sell({ productId: eva.id, qty: 10 }, ME)); (await inv.sell({ productId: big.id, qty: 10 }, ME));
  at('2026-12-20T12:00:00Z'); (await inv.sell({ productId: eva.id, qty: 30 }, ME)); (await inv.sell({ productId: jug.id, qty: 5 }, ME)); (await inv.sell({ productId: big.id, qty: 4 }, ME));
  at('2026-12-28T12:00:00Z');
  const perf = (await inv.performance());
  const by = (n) => perf.items.find((i) => i.name === n);
  const tags = (n) => by(n).tags.map((t) => t.label);
  assert.equal(perf.items[0].name, 'Eva 75cl');
  assert.ok(tags('Eva 75cl').includes('Top earner') && tags('Eva 75cl').includes('Growing'));
  assert.ok(tags('Dispenser').includes('Slowing'));
  assert.ok(tags('Jug').includes('Thin margin') && tags('Jug').includes('New'));
  assert.ok(tags('Cap').includes('Not selling'));
  assert.ok(perf.insights.length >= 3);
});

test('two sales at the same moment cannot both take the last units', async () => {
  const { inv } = await setup();
  const p = await addEva(inv, 5);
  const results = await Promise.allSettled(Array.from({ length: 6 }, () => inv.sell({ productId: p.id, qty: 1 }, ME)));
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 5);
  assert.equal(results.filter((r) => r.status === 'rejected').length, 1);
  assert.equal((await inv.product(p.id)).stock, 0);
  // the database itself also refuses two live products with the same name
  await assert.rejects(inv.db.collection('products').insertOne({ _id: 999, name: 'x', key: 'eva75cl', active: 1 }), /duplicate key/);
});

test('separate copies of the app take turns, so they cannot oversell either', async () => {
  const a = await open();
  const b = await open({ dbName: a.db.databaseName });
  const p = await addEva(a, 5);
  const results = await Promise.allSettled(Array.from({ length: 10 }, (_, i) => (i % 2 ? a : b).sell({ productId: p.id, qty: 1 }, ME)));
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 5);
  assert.ok(results.filter((r) => r.status === 'rejected').every((r) => /Only 0/.test(r.reason.message)));
  assert.equal((await a.product(p.id)).stock, 0);
  // a lock left behind by a copy that died is taken over once it expires
  await a.db.collection('locks').insertOne({ _id: 'write', owner: 'dead', until: Date.now() - 1 });
  await a.setPrice(p.id, 'price', 2500);
});

test('chart data: every day is present, totals match the books, long periods group by month', async () => {
  const { inv, at } = await setup();
  const p = await addEva(inv, 100);
  at('2026-12-02T12:00:00Z'); await inv.sell({ productId: p.id, qty: 5 }, ME);
  at('2026-12-10T12:00:00Z'); await inv.expense({ amount: 500, note: 'fuel' }, ME);
  at('2026-12-20T12:00:00Z'); await inv.sell({ productId: p.id, qty: 3 }, ME); await inv.damage({ productId: p.id, qty: 1 }, ME);
  at('2026-12-28T12:00:00Z');
  const sum = (points, field) => points.reduce((n, x) => n + x[field], 0);
  const month = await inv.trend('2026-12-01', '2026-12-28');
  const books = await inv.summary('2026-12-01', '2026-12-28');
  assert.equal(month.points.length, 28);
  assert.equal(sum(month.points, 'revenue'), books.revenue);
  assert.equal(sum(month.points, 'profit'), books.netProfit);
  const year = await inv.trend('2026-01-01', '2026-12-28');
  assert.equal(year.unit, 'month');
  assert.equal(year.points.length, 12);
  assert.equal(year.points[11].revenue, books.revenue);
  const day = await inv.trend('2026-12-28', '2026-12-28');
  assert.deepEqual([day.widened, day.points.length, day.points[0].key], [true, 7, '2026-12-22']);
  const g = await inv.goal();
  assert.equal(g.progress.length, 28);
  assert.equal(g.progress.at(-1), g.soFar);
});

test('editing a product fixes its name everywhere, refuses a name in use, and saves all or nothing', async () => {
  const { inv } = await setup();
  const p = await addEva(inv, 10);
  await inv.addProduct({ name: 'Nestle', cost: 100, price: 200 }, ME);
  await inv.sell({ productId: p.id, qty: 1 }, ME);
  await inv.editProduct(p.id, { name: '  Eva   50cl ' });
  const fixed = await inv.product(p.id);
  assert.deepEqual([fixed.name, fixed.price, fixed.cost, fixed.stock], ['Eva 50cl', 220000, 180000, 9]);
  assert.equal((await inv.entries({ from: '2026-12-01', to: '2026-12-31' }))[0].product, 'Eva 50cl');
  await inv.editProduct(p.id, { name: 'EVA 50cl' }); // only the capitals
  await assert.rejects(inv.editProduct(p.id, { name: 'nestle', price: 999 }), /already exists/);
  await assert.rejects(inv.editProduct(p.id, { name: '123' }), /needs some letters/);
  await assert.rejects(inv.editProduct(p.id, { name: 'Good name', price: -1 }), UserError);
  assert.deepEqual([(await inv.product(p.id)).name, (await inv.product(p.id)).price], ['EVA 50cl', 220000]);
});
