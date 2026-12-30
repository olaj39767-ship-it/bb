const crypto = require('node:crypto');
const { MongoClient } = require('mongodb');
const { toKobo, naira, dayIn, addDays } = require('./util');

class UserError extends Error {}

const key = (name) => name.toLowerCase().replace(/[^a-z0-9.]/g, '');
// How each entry type changes stock
const SIGN = { opening: 1, restock: 1, sale: -1, damage: -1, expense: 0, payment: 0, supplier_payment: 0 };
// Deleted things wait in the trash this long before they are erased for good.
const RETENTION_DAYS = 7;
const RETENTION_MS = RETENTION_DAYS * 86400000;
const ckey = (name) => String(name ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
// Mongo documents use an integer _id; the rest of the app works with `id`.
const row = (d) => { if (!d) return d; const { _id, ...rest } = d; return { ...rest, id: _id }; };

// MongoDB-backed ledger. Money is integer kobo. Every function that touches the database is async.
async function createInventory({ uri, dbName = 'water_inventory', timezone = 'Africa/Lagos', lowStock = 10, now = () => new Date() } = {}) {
  if (!uri) throw new UserError('MONGODB_URI is not set.');
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 8000 });
  try { await client.connect(); } catch (e) { await client.close().catch(() => {}); throw e; }
  const db = client.db(dbName);
  const C = {
    products: db.collection('products'), entries: db.collection('entries'), settings: db.collection('settings'), counters: db.collection('counters'),
    customer_deletions: db.collection('customer_deletions'), supplier_deletions: db.collection('supplier_deletions'),
    locks: db.collection('locks'), sessions: db.collection('sessions'), login_tries: db.collection('login_tries'),
  };
  await Promise.all([
    C.products.createIndex({ key: 1 }, { unique: true, partialFilterExpression: { active: 1 }, name: 'product_key_active' }),
    C.entries.createIndex({ day: 1 }),
    C.entries.createIndex({ product_id: 1 }),
    C.sessions.createIndex({ expires: 1 }, { expireAfterSeconds: 0 }),
    C.login_tries.createIndex({ expires: 1 }, { expireAfterSeconds: 0 }),
  ]);

  const expired = (ts) => Date.parse(ts) + RETENTION_MS <= now().getTime();
  const daysLeft = (ts) => Math.max(0, Math.ceil((Date.parse(ts) + RETENTION_MS - now().getTime()) / 86400000));
  const today = () => dayIn(timezone, now());
  const nextId = async (name) => (await C.counters.findOneAndUpdate({ _id: name }, { $inc: { seq: 1 } }, { upsert: true, returnDocument: 'after' })).seq;

  // One writer at a time, across every running copy of the app (Vercel may run several). Every change that reads
  // before it writes runs through here, so two requests can never both see the same stock and both sell it.
  // Copies take turns through a lock document; it expires by itself if the copy holding it dies.
  const LOCK_MS = 30000;
  async function withLock(fn) {
    const owner = crypto.randomUUID();
    const giveUp = Date.now() + 10000;
    for (;;) {
      try {
        // Matches a free or expired lock. If someone holds it, the upsert collides with their document instead.
        await C.locks.updateOne({ _id: 'write', until: { $lt: Date.now() } }, { $set: { owner, until: Date.now() + LOCK_MS } }, { upsert: true });
        break;
      } catch (e) {
        if (e.code !== 11000) throw e;
        if (Date.now() > giveUp) throw new UserError('The app is busy. Please try again.');
        await new Promise((r) => setTimeout(r, 20 + Math.random() * 60));
      }
    }
    try { return await fn(); }
    finally { await C.locks.deleteOne({ _id: 'write', owner }).catch(() => {}); }
  }
  let chain = Promise.resolve();
  const tx = (fn) => { const run = chain.then(() => withLock(fn)); chain = run.catch(() => {}); return run; };

  // Logins live in the database so every copy of the app recognises them. MongoDB clears expired ones itself.
  const TRY_WINDOW_MS = 300000;
  const auth = {
    addSession: (id, ms) => C.sessions.insertOne({ _id: id, expires: new Date(Date.now() + ms) }),
    hasSession: async (id) => Boolean(await C.sessions.findOne({ _id: id, expires: { $gt: new Date() } })),
    // Counts this try and returns how many there have been from this address in the current 5 minutes.
    countTry: async (ip) => {
      const window = Math.floor(Date.now() / TRY_WINDOW_MS);
      return (await C.login_tries.findOneAndUpdate({ _id: `${ip}|${window}` },
        { $inc: { n: 1 }, $setOnInsert: { expires: new Date((window + 1) * TRY_WINDOW_MS) } }, { upsert: true, returnDocument: 'after' })).n;
    },
    clearTries: (ip) => C.login_tries.deleteOne({ _id: `${ip}|${Math.floor(Date.now() / TRY_WINDOW_MS)}` }),
  };

  const STOCK = { $sum: { $switch: { branches: Object.entries(SIGN).filter(([, s]) => s).map(([t, s]) => ({ case: { $eq: ['$type', t] }, then: { $multiply: [s, '$qty'] } })), default: 0 } } };
  const stockMap = async (ids) => new Map((await C.entries.aggregate([
    { $match: { voided: 0, product_id: ids ? { $in: ids } : { $ne: null } } },
    { $group: { _id: '$product_id', s: STOCK } },
  ]).toArray()).map((r) => [r._id, r.s]));
  const stockOf = async (id) => (await stockMap([id])).get(id) ?? 0;

  const withStock = (p, stock) => ({ ...p, stock, low: stock <= lowStock });
  const products = async () => {
    const [list, stock] = await Promise.all([C.products.find({ active: 1 }).toArray(), stockMap()]);
    return list.map(row).map((p) => withStock(p, stock.get(p.id) ?? 0)).sort((a, b) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }));
  };
  const product = async (id) => {
    const p = row(await C.products.findOne({ _id: id, active: 1 }));
    if (!p) throw new UserError('That product no longer exists.');
    return withStock(p, await stockOf(id));
  };
  // Product names for a set of rows, including products that have since been deleted.
  const withProductNames = async (rows) => {
    const ids = [...new Set(rows.map((e) => e.product_id).filter((id) => id != null))];
    const names = new Map((ids.length ? await C.products.find({ _id: { $in: ids } }).toArray() : []).map((p) => [p._id, p.name]));
    return rows.map((e) => ({ ...e, product: e.product_id != null ? names.get(e.product_id) ?? null : null }));
  };

  // Returns every product a typed name could mean: exact match wins.
  async function find(text) {
    const all = await products();
    const k = key(text);
    if (!k) return [];
    const exact = all.filter((p) => p.key === k);
    if (exact.length) return exact;
    const words = text.toLowerCase().split(/\s+/).map(key).filter(Boolean);
    return all.filter((p) => words.every((w) => p.key.includes(w)));
  }

  const money = (n, label) => {
    if (!Number.isFinite(n) || n < 0 || n > 1e10) throw new UserError(`${label} must be a valid amount.`);
    return toKobo(n);
  };
  const count = (n, { zero = false } = {}) => {
    if (!Number.isInteger(n) || n < (zero ? 0 : 1) || n > 1e7) throw new UserError('Quantity must be a whole number.');
    return n;
  };

  async function insert(e) {
    const id = await nextId('entries');
    await C.entries.insertOne({
      _id: id, product_id: null, qty: 0, unit_price: 0, unit_cost: 0, prev_cost: null, new_cost: null, amount: 0, note: '',
      customer: '', supplier: '', paid: 0, voided: 0, voided_at: null, ...e, day: today(), at: now().toISOString(),
    });
    return id;
  }

  const productName = (text) => {
    const name = String(text ?? '').trim().replace(/\s+/g, ' ').slice(0, 60);
    if (!key(name) || /^[\d.]+$/.test(key(name))) throw new UserError('Product name needs some letters, e.g. "Eva 75cl".');
    return name;
  };

  async function addProduct({ name, cost, price, qty = 0 }, by) {
    name = productName(name);
    const c = money(cost, 'Cost price'), p = money(price, 'Selling price');
    count(qty, { zero: true });
    return tx(async () => {
      if (await C.products.findOne({ key: key(name), active: 1 })) throw new UserError(`"${name}" already exists.`);
      const id = await nextId('products');
      await C.products.insertOne({ _id: id, name, key: key(name), cost: c, price: p, active: 1, deleted_at: null });
      if (qty) await insert({ type: 'opening', product_id: id, qty, unit_cost: c, amount: c * qty, by });
      return product(id);
    });
  }

  function sell({ productId, qty, price, customer = '', paid }, by) {
    return tx(async () => {
      const p = await product(productId);
      count(qty);
      if (qty > p.stock) throw new UserError(`Only ${p.stock} of ${p.name} in stock.`);
      const unit = price === undefined ? p.price : money(price, 'Price');
      const name = String(customer ?? '').trim().replace(/\s+/g, ' ').slice(0, 80);
      const amount = unit * qty;
      // Leaving "paid" out means the customer paid in full; anything less is credit and needs a name.
      const paidNow = paid === undefined ? amount : money(paid, 'Amount paid');
      if (paidNow > amount) throw new UserError('Amount paid cannot be more than the sale total.');
      if (paidNow < amount && !name) throw new UserError("Enter the customer's name for a credit sale.");
      const id = await insert({ type: 'sale', product_id: p.id, qty, unit_price: unit, unit_cost: p.cost, amount, paid: paidNow, customer: name, by });
      return { id, qty, unit, amount, paid: paidNow, owed: amount - paidNow, customer: name, product: await product(p.id) };
    });
  }

  function restock({ productId, qty, cost, supplier = '', paid }, by) {
    return tx(async () => {
      const p = await product(productId);
      count(qty);
      const unit = cost === undefined ? p.cost : money(cost, 'Cost price');
      const amount = unit * qty;
      const name = String(supplier ?? '').trim().replace(/\s+/g, ' ').slice(0, 80);
      // Leaving "paid" out means the supplier was paid in full; anything less is credit and needs a supplier name.
      const paidNow = paid === undefined ? amount : money(paid, 'Amount paid');
      if (paidNow > amount) throw new UserError('Amount paid cannot be more than the purchase total.');
      if (paidNow < amount && !name) throw new UserError("Enter the supplier's name for stock bought on credit.");
      // Weighted average cost keeps profit figures fair when supplier prices move
      const avg = Math.round((p.stock * p.cost + qty * unit) / (p.stock + qty));
      await C.products.updateOne({ _id: p.id }, { $set: { cost: avg } });
      const id = await insert({ type: 'restock', product_id: p.id, qty, unit_cost: unit, prev_cost: p.cost, new_cost: avg, amount, paid: paidNow, supplier: name, by });
      return { id, qty, amount, paid: paidNow, owed: amount - paidNow, supplier: name, product: await product(p.id) };
    });
  }

  function damage({ productId, qty, note = '' }, by) {
    return tx(async () => {
      const p = await product(productId);
      count(qty);
      if (qty > p.stock) throw new UserError(`Only ${p.stock} of ${p.name} in stock.`);
      const id = await insert({ type: 'damage', product_id: p.id, qty, unit_cost: p.cost, amount: p.cost * qty, note: String(note).slice(0, 120), by });
      return { id, qty, amount: p.cost * qty, product: await product(p.id) };
    });
  }

  async function expense({ amount, note }, by) {
    const a = money(amount, 'Expense');
    note = String(note ?? '').trim().slice(0, 120);
    if (!a) throw new UserError('Expense must be more than zero.');
    if (!note) throw new UserError('Say what the expense was for.');
    return { id: await insert({ type: 'expense', amount: a, note, by }), amount: a, note };
  }

  function setPrice(productId, field, value) {
    if (!['price', 'cost'].includes(field)) throw new UserError('Unknown price field.');
    return tx(async () => {
      await product(productId);
      await C.products.updateOne({ _id: productId }, { $set: { [field]: money(value, 'Price') } });
      return product(productId);
    });
  }

  // Changes only what is given. Records point at the product, not its name, so past sales show the new name too.
  function editProduct(productId, { name, price, cost }) {
    return tx(async () => {
      await product(productId);
      const change = {};
      if (name !== undefined) {
        change.name = productName(name);
        change.key = key(change.name);
        if (await C.products.findOne({ key: change.key, active: 1, _id: { $ne: productId } })) throw new UserError(`"${change.name}" already exists.`);
      }
      if (price !== undefined) change.price = money(price, 'Selling price');
      if (cost !== undefined) change.cost = money(cost, 'Cost price');
      if (Object.keys(change).length) await C.products.updateOne({ _id: productId }, { $set: change });
      return product(productId);
    });
  }

  function removeProduct(productId) {
    return tx(async () => {
      const p = await product(productId);
      if (p.stock > 0) throw new UserError(`${p.name} still has ${p.stock} in stock. Sell it, record it as lost, or delete the stock record you added by mistake, then delete the product.`);
      await C.products.updateOne({ _id: p.id }, { $set: { active: 0, deleted_at: now().toISOString() } });
      return p;
    });
  }

  function restoreProduct(productId) {
    return tx(async () => {
      const p = await C.products.findOne({ _id: productId });
      if (!p || p.active || !p.deleted_at || expired(p.deleted_at)) throw new UserError('That product is not in the trash.');
      if (await C.products.findOne({ key: p.key, active: 1 })) throw new UserError(`"${p.name}" already exists. Delete or rename that one first.`);
      await C.products.updateOne({ _id: p._id }, { $set: { active: 1, deleted_at: null } });
      return product(p._id);
    });
  }

  const entry = async (id) => {
    const e = row(await C.entries.findOne({ _id: id }));
    return e && (await withProductNames([e]))[0];
  };

  // Nothing is ever deleted at once; a voided entry simply stops counting.
  function voidEntry(id) {
    return tx(async () => {
      const e = await entry(id);
      if (!e || e.voided) throw new UserError(`No active record #${id}.`);
      if (e.product_id && SIGN[e.type] > 0 && (await stockOf(e.product_id)) - e.qty < 0)
        throw new UserError(`Can't delete #${id}: some of that stock has already been sold.`);
      // Cancelling a credit sale that the customer has already paid off would leave them with negative debt.
      if (e.type === 'sale' && e.customer && (await balanceOf('customer', e.customer)) - (e.amount - e.paid) < 0)
        throw new UserError(`Can't delete #${id}: ${e.customer} has already paid for it. Delete their payment first.`);
      if (e.type === 'restock' && e.supplier && (await balanceOf('supplier', e.supplier)) - (e.amount - e.paid) < 0)
        throw new UserError(`Can't delete #${id}: you have already paid ${e.supplier} for it. Delete that payment first.`);
      await C.entries.updateOne({ _id: id }, { $set: { voided: 1, voided_at: now().toISOString() } });
      if (e.type === 'restock') await C.products.updateOne({ _id: e.product_id, cost: e.new_cost }, { $set: { cost: e.prev_cost } });
      if (e.product_id && SIGN[e.type] < 0) {
        // A product archived after its stock sold out comes back when that sale is cancelled.
        const pr = await C.products.findOne({ _id: e.product_id });
        if (pr && !pr.active && !(await C.products.findOne({ key: pr.key, active: 1 }))) await C.products.updateOne({ _id: pr._id }, { $set: { active: 1, deleted_at: null } });
      }
      return e;
    });
  }

  function restoreEntry(id) {
    return tx(async () => {
      const e = await entry(id);
      if (!e || !e.voided || !e.voided_at || expired(e.voided_at)) throw new UserError(`Record #${id} is not in the trash.`);
      if (e.product_id) {
        const p = await C.products.findOne({ _id: e.product_id });
        if (!p?.active) throw new UserError(`Restore the product "${e.product}" first.`);
        const have = await stockOf(e.product_id);
        if (SIGN[e.type] < 0 && have < e.qty) throw new UserError(`Can't restore #${id}: it needs ${e.qty} ${e.product} but only ${have} are in stock.`);
      }
      for (const kind of Object.keys(PARTIES)) {
        const { col, pay } = PARTIES[kind];
        if (e.type !== pay) continue;
        if (!e[col]) throw new UserError(`That ${kind} has been erased.`);
        if ((await cutoffId(kind, e[col])) >= e.id) throw new UserError(`Restore the ${kind} "${e[col]}" first.`);
        if ((await balanceOf(kind, e[col])) < e.amount) throw new UserError(kind === 'customer'
          ? `Can't restore #${id}: ${e.customer} no longer owes that much.`
          : `Can't restore #${id}: you no longer owe ${e.supplier} that much.`);
      }
      await C.entries.updateOne({ _id: id }, { $set: { voided: 0, voided_at: null } });
      if (e.type === 'restock') await C.products.updateOne({ _id: e.product_id, cost: e.prev_cost }, { $set: { cost: e.new_cost } });
      return e;
    });
  }

  // ---- Credit ledgers ----------------------------------------------------
  // Customers owe us for what they were sold; we owe suppliers for stock bought on credit. Same rules for both:
  // balance = billed - paid at the time - payments made later. Deleting a party hides their earlier records;
  // anything recorded afterwards starts a fresh account.
  const PARTIES = {
    customer: { col: 'customer', charge: 'sale', pay: 'payment', table: 'customer_deletions' },
    supplier: { col: 'supplier', charge: 'restock', pay: 'supplier_payment', table: 'supplier_deletions' },
  };
  const cutoffId = async (kind, name) => (await C[PARTIES[kind].table].findOne({ _id: ckey(name) }))?.upto_id ?? 0;
  const partyEntries = async (kind) => {
    const { col, charge, pay } = PARTIES[kind];
    return (await C.entries.find({ voided: 0, type: { $in: [charge, pay] }, [col]: { $ne: '' } }).sort({ _id: 1 }).toArray()).map(row);
  };
  const ledgerRows = async (kind, name) => {
    const cut = await cutoffId(kind, name);
    const { col } = PARTIES[kind];
    return (await partyEntries(kind)).filter((e) => e.id > cut && ckey(e[col]) === ckey(name));
  };
  const balanceOf = async (kind, name) => (await ledgerRows(kind, name)).reduce((n, e) => n + (e.type === PARTIES[kind].charge ? e.amount - e.paid : -e.amount), 0);

  // `sold` is the total billed to a customer (or bought from a supplier); `sales` counts those bills.
  async function partyList(kind) {
    const { col, charge, table } = PARTIES[kind];
    const rows = await partyEntries(kind);
    const cuts = new Map((await C[table].find().toArray()).map((r) => [r._id, r.upto_id]));
    const byKey = new Map();
    for (const e of rows) {
      const k = ckey(e[col]);
      if (e.id <= (cuts.get(k) ?? 0)) continue;
      const c = byKey.get(k) ?? { name: e[col], sold: 0, paid: 0, sales: 0, lastDay: e.day, open: [], payments: 0 };
      c.name = e[col]; // latest spelling wins
      c.lastDay = e.day;
      if (e.type === charge) { c.sold += e.amount; c.paid += e.paid; c.sales++; c.open.push({ day: e.day, left: e.amount - e.paid }); }
      else { c.paid += e.amount; c.payments += e.amount; }
      byKey.set(k, c);
    }
    const to = today();
    const daysSince = (day) => Math.round((Date.parse(to + 'T00:00:00Z') - Date.parse(day + 'T00:00:00Z')) / 86400000);
    const aging = { current: 0, d30: 0, d60: 0 }; // by age of the unpaid part of each bill
    const list = [...byKey.values()].map((c) => {
      // Later payments settle the oldest bills first, so the age shown is the oldest debt that is still open.
      let pool = c.payments;
      for (const bill of c.open) { const used = Math.min(pool, bill.left); bill.left -= used; pool -= used; }
      const unpaid = c.open.filter((x) => x.left > 0);
      const balance = c.sold - c.paid;
      const oldestDay = unpaid[0]?.day ?? null;
      for (const x of unpaid) aging[daysSince(x.day) > 60 ? 'd60' : daysSince(x.day) > 30 ? 'd30' : 'current'] += x.left;
      return { name: c.name, sold: c.sold, paid: c.paid, balance, sales: c.sales, lastDay: c.lastDay, oldestDay, daysOwing: balance > 0 && oldestDay ? daysSince(oldestDay) : 0 };
    }).sort((a, b) => b.balance - a.balance || a.name.localeCompare(b.name));
    const owing = list.filter((c) => c.balance > 0);
    return { list, total: owing.reduce((n, c) => n + c.balance, 0), owingCount: owing.length, overdue: aging.d30 + aging.d60, aging };
  }
  const customers = () => partyList('customer');
  const suppliers = () => partyList('supplier');

  function payParty(kind, { name, amount, note = '' }, by) {
    return tx(async () => {
      const { col, pay } = PARTIES[kind];
      const typed = String(name ?? '').trim().replace(/\s+/g, ' ');
      const match = (await partyList(kind)).list.find((c) => ckey(c.name) === ckey(typed));
      if (!match) throw new UserError(`No ${kind} called "${typed}".`);
      const a = money(amount, 'Payment');
      if (!a) throw new UserError('Payment must be more than zero.');
      if (match.balance <= 0) throw new UserError(kind === 'customer' ? `${match.name} does not owe anything.` : `You do not owe ${match.name} anything.`);
      if (a > match.balance) throw new UserError(kind === 'customer' ? `${match.name} only owes ${naira(match.balance)}.` : `You only owe ${match.name} ${naira(match.balance)}.`);
      const id = await insert({ type: pay, amount: a, [col]: match.name, note: String(note ?? '').trim().slice(0, 120), by });
      return { id, amount: a, [col]: match.name, balance: match.balance - a };
    });
  }
  const receivePayment = ({ customer, amount, note }, by) => payParty('customer', { name: customer, amount, note }, by);
  const paySupplier = ({ supplier, amount, note }, by) => payParty('supplier', { name: supplier, amount, note }, by);

  // Everything one party was billed and paid, oldest first, with a running balance.
  async function statementOf(kind, name) {
    const { col, charge } = PARTIES[kind];
    const rows = await withProductNames(await ledgerRows(kind, name));
    if (!rows.length) throw new UserError(`No ${kind} called "${name}".`);
    let balance = 0;
    const lines = rows.map((e) => {
      if (e.type === charge) {
        balance += e.amount - e.paid;
        return { id: e.id, day: e.day, kind: charge, text: `${e.qty} × ${e.product}`, charge: e.amount, payment: e.paid, balance };
      }
      balance -= e.amount;
      return { id: e.id, day: e.day, kind: 'payment', text: e.note || (kind === 'customer' ? 'Payment received' : 'Payment made'), charge: 0, payment: e.amount, balance };
    });
    return { name: rows.at(-1)[col], balance, lines };
  }
  const statement = (name) => statementOf('customer', name);
  const supplierStatement = (name) => statementOf('supplier', name);

  // Deleting a party hides their account and wipes the balance from your books. The sales and purchases themselves
  // stay in your profit figures.
  function removeParty(kind, name) {
    return tx(async () => {
      const { col, table } = PARTIES[kind];
      const match = (await partyList(kind)).list.find((c) => ckey(c.name) === ckey(name));
      if (!match) throw new UserError(`No ${kind} called "${name}".`);
      const upto = (await C.entries.find({ [col]: { $ne: '' } }, { projection: { [col]: 1 } }).toArray())
        .filter((e) => ckey(e[col]) === ckey(match.name)).reduce((n, e) => Math.max(n, e._id), 0);
      await C[table].replaceOne({ _id: ckey(match.name) }, { _id: ckey(match.name), key: ckey(match.name), name: match.name, upto_id: upto, balance: Math.max(0, match.balance), deleted_at: now().toISOString() }, { upsert: true });
      return match;
    });
  }

  function restoreParty(kind, name) {
    return tx(async () => {
      const { table } = PARTIES[kind];
      const doc = await C[table].findOne({ _id: ckey(name) });
      if (!doc || expired(doc.deleted_at)) throw new UserError(`That ${kind} is not in the trash.`);
      await C[table].deleteOne({ _id: doc._id });
      return { name: doc.name, balance: doc.balance };
    });
  }

  // Fix a spelling, or change a name. Only this party's live records change; the account keeps its history.
  // A name that already belongs to another customer or supplier is refused, so two accounts are never merged by accident.
  function renameParty(kind, name, to) {
    return tx(async () => {
      const { col, table } = PARTIES[kind];
      const match = (await partyList(kind)).list.find((c) => ckey(c.name) === ckey(name));
      if (!match) throw new UserError(`No ${kind} called "${name}".`);
      const next = String(to ?? '').trim().replace(/\s+/g, ' ').slice(0, 60);
      if (!next) throw new UserError('Type the new name.');
      if (next === match.name) return match;
      if (ckey(next) !== ckey(match.name)) {
        if ((await partyList(kind)).list.some((c) => ckey(c.name) === ckey(next))) throw new UserError(`You already have a ${kind} called "${next}".`);
        if (await C[table].findOne({ _id: ckey(next) })) throw new UserError(`"${next}" is in Activity › Deleted. Restore it, or pick another name.`);
      }
      const cut = await cutoffId(kind, match.name);
      const ids = (await C.entries.find({ [col]: { $ne: '' }, _id: { $gt: cut } }, { projection: { [col]: 1 } }).toArray())
        .filter((e) => ckey(e[col]) === ckey(match.name)).map((e) => e._id);
      if (ids.length) await C.entries.updateMany({ _id: { $in: ids } }, { $set: { [col]: next } });
      return { name: next, was: match.name };
    });
  }
  const renameCustomer = (name, to) => renameParty('customer', name, to);
  const renameSupplier = (name, to) => renameParty('supplier', name, to);
  const removeCustomer = (name) => removeParty('customer', name);
  const restoreCustomer = (name) => restoreParty('customer', name);
  const removeSupplier = (name) => removeParty('supplier', name);
  const restoreSupplier = (name) => restoreParty('supplier', name);

  // Everything waiting to be erased, soonest first.
  async function trash() {
    const stamp = (ts) => ({ deletedAt: ts, daysLeft: daysLeft(ts) });
    const voided = (await C.entries.find({ voided: 1, voided_at: { $ne: null } }).sort({ voided_at: -1 }).toArray()).map(row);
    const records = (await withProductNames(voided)).filter((e) => !expired(e.voided_at)).map((e) => ({ ...e, ...stamp(e.voided_at) }));
    const prods = (await C.products.find({ active: 0, deleted_at: { $ne: null } }).sort({ deleted_at: -1 }).toArray())
      .filter((p) => !expired(p.deleted_at)).map((p) => ({ id: p._id, name: p.name, cost: p.cost, price: p.price, ...stamp(p.deleted_at) }));
    const parties = async (table) => (await C[table].find().sort({ deleted_at: -1 }).toArray())
      .filter((c) => !expired(c.deleted_at)).map((c) => ({ name: c.name, balance: c.balance, ...stamp(c.deleted_at) }));
    const people = await parties('customer_deletions'), vendors = await parties('supplier_deletions');
    return { retentionDays: RETENTION_DAYS, records, products: prods, customers: people, suppliers: vendors,
      count: records.length + prods.length + people.length + vendors.length };
  }

  // Erases whatever has been in the trash longer than the retention period. Safe to call as often as you like.
  // A deleted product that still has sales history is kept out of sight so old reports keep their names.
  function purge() {
    return tx(async () => {
      const cutoff = new Date(now().getTime() - RETENTION_MS).toISOString();
      const out = { records: 0, products: 0, customers: 0, suppliers: 0 };
      out.records = (await C.entries.deleteMany({ voided: 1, voided_at: { $ne: null, $lte: cutoff } })).deletedCount;
      for (const [kind, { col, table }] of Object.entries(PARTIES)) {
        for (const d of await C[table].find({ deleted_at: { $lte: cutoff } }).toArray()) {
          const ids = (await C.entries.find({ [col]: { $ne: '' }, _id: { $lte: d.upto_id } }, { projection: { [col]: 1 } }).toArray())
            .filter((e) => ckey(e[col]) === d._id).map((e) => e._id);
          if (ids.length) await C.entries.updateMany({ _id: { $in: ids } }, { $set: { [col]: '' } });
          await C[table].deleteOne({ _id: d._id });
          out[`${kind}s`]++;
        }
      }
      for (const p of await C.products.find({ active: 0, deleted_at: { $ne: null, $lte: cutoff } }).toArray())
        if (!(await C.entries.findOne({ product_id: p._id }))) { await C.products.deleteOne({ _id: p._id }); out.products++; }
      return out;
    });
  }

  async function undo(by) {
    const last = await C.entries.findOne({ by, voided: 0, day: today() }, { sort: { _id: -1 } });
    if (!last) throw new UserError('You have nothing to undo today.');
    return voidEntry(last._id);
  }

  async function entries({ from, to, type, limit = 200 }) {
    const filter = { voided: 0, day: { $gte: from, $lte: to } };
    if (type) filter.type = type;
    let cursor = C.entries.find(filter).sort({ _id: -1 });
    if (limit > 0) cursor = cursor.limit(limit);
    return withProductNames((await cursor.toArray()).map(row));
  }

  async function summary(from, to) {
    if (from > to) [from, to] = [to, from];
    const rows = await entries({ from, to, limit: -1 });
    const s = { from, to, revenue: 0, costOfSales: 0, expenses: 0, damaged: 0, purchases: 0, unitsSold: 0, salesCount: 0, cashCollected: 0, creditGiven: 0, stockOnCredit: 0, paidForStock: 0 };
    const byProduct = new Map(), byDay = new Map(), expenseList = [];
    for (const e of rows) {
      if (e.type === 'sale') {
        s.revenue += e.amount; s.costOfSales += e.unit_cost * e.qty; s.unitsSold += e.qty; s.salesCount++;
        s.cashCollected += e.paid; s.creditGiven += e.amount - e.paid;
        const p = byProduct.get(e.product_id) ?? { name: e.product, qty: 0, revenue: 0 };
        p.qty += e.qty; p.revenue += e.amount; byProduct.set(e.product_id, p);
        byDay.set(e.day, (byDay.get(e.day) ?? 0) + e.amount);
      } else if (e.type === 'expense') { s.expenses += e.amount; expenseList.push({ id: e.id, day: e.day, note: e.note, amount: e.amount }); }
      else if (e.type === 'damage') s.damaged += e.amount;
      else if (e.type === 'restock') { s.purchases += e.amount; s.paidForStock += e.paid; s.stockOnCredit += e.amount - e.paid; }
      else if (e.type === 'payment') s.cashCollected += e.amount;
      else if (e.type === 'supplier_payment') s.paidForStock += e.amount;
    }
    s.grossProfit = s.revenue - s.costOfSales;
    s.netProfit = s.grossProfit - s.expenses - s.damaged;
    s.products = [...byProduct.values()].sort((a, b) => b.revenue - a.revenue);
    s.days = [...byDay].map(([day, revenue]) => ({ day, revenue })).sort((a, b) => a.day.localeCompare(b.day));
    s.expenseList = expenseList;
    return s;
  }

  async function stock() {
    const items = await products();
    return {
      items,
      units: items.reduce((n, p) => n + p.stock, 0),
      costValue: items.reduce((n, p) => n + p.stock * p.cost, 0),
      saleValue: items.reduce((n, p) => n + p.stock * p.price, 0),
    };
  }

  async function projections({ historyDays = 30, horizonDays = 30, coverageDays = 14 } = {}) {
    for (const [label, value] of [['History window', historyDays], ['Forecast horizon', horizonDays], ['Stock coverage', coverageDays]]) {
      if (!Number.isInteger(value) || value < 1 || value > 365) throw new UserError(`${label} must be between 1 and 365 days.`);
    }
    const to = today();
    const from = addDays(to, 1 - historyDays);
    const history = await C.entries.aggregate([
      { $match: { type: 'sale', voided: 0, day: { $gte: from, $lte: to } } },
      { $group: { _id: '$product_id', units: { $sum: '$qty' }, revenue: { $sum: '$amount' }, cost: { $sum: { $multiply: ['$unit_cost', '$qty'] } } } },
    ]).toArray();
    const byProduct = new Map(history.map((r) => [r._id, r]));
    const items = (await products()).map((p) => {
      const sales = byProduct.get(p.id);
      const unitsSold = Number(sales?.units ?? 0);
      const dailyUnits = unitsSold / historyDays;
      const revenuePerUnit = unitsSold ? sales.revenue / unitsSold : 0;
      const grossProfitPerUnit = unitsSold ? (sales.revenue - sales.cost) / unitsSold : 0;
      const daysOfStock = dailyUnits ? p.stock / dailyUnits : null;
      const reorderQty = dailyUnits ? Math.max(0, Math.ceil(dailyUnits * coverageDays - p.stock)) : 0;
      return {
        id: p.id, name: p.name, stock: p.stock, unitsSold, dailyUnits,
        daysOfStock, reorderQty,
        forecastUnits: Math.round(dailyUnits * horizonDays * 10) / 10,
        forecastRevenue: Math.round(dailyUnits * horizonDays * revenuePerUnit),
        forecastGrossProfit: Math.round(dailyUnits * horizonDays * grossProfitPerUnit),
        status: unitsSold === 0 ? 'no-sales' : p.stock === 0 ? 'out' : daysOfStock <= coverageDays ? 'reorder' : 'healthy',
      };
    });
    return { from, to, historyDays, horizonDays, coverageDays, items };
  }

  // Profit & loss for a period, with the same-length period before it for comparison.
  async function profitLoss(from, to) {
    if (from > to) [from, to] = [to, from];
    const build = async (a, b) => {
      const rows = await entries({ from: a, to: b, limit: -1 });
      const r = { from: a, to: b, revenue: 0, costOfSales: 0, damaged: 0, expenses: 0 };
      const byProduct = new Map(), byNote = new Map();
      for (const e of rows) {
        if (e.type === 'sale') {
          const cost = e.unit_cost * e.qty;
          r.revenue += e.amount; r.costOfSales += cost;
          const p = byProduct.get(e.product_id) ?? { name: e.product, qty: 0, revenue: 0, cost: 0 };
          p.qty += e.qty; p.revenue += e.amount; p.cost += cost; byProduct.set(e.product_id, p);
        } else if (e.type === 'expense') {
          r.expenses += e.amount;
          const k = e.note.toLowerCase();
          const g = byNote.get(k) ?? { note: e.note, count: 0, amount: 0 };
          g.count++; g.amount += e.amount; byNote.set(k, g);
        } else if (e.type === 'damage') r.damaged += e.amount;
      }
      r.grossProfit = r.revenue - r.costOfSales;
      r.netProfit = r.grossProfit - r.expenses - r.damaged;
      r.grossMargin = r.revenue ? r.grossProfit / r.revenue : null;
      r.netMargin = r.revenue ? r.netProfit / r.revenue : null;
      r.products = [...byProduct.values()].map((p) => ({ ...p, profit: p.revenue - p.cost })).sort((x, y) => y.profit - x.profit);
      r.expenseGroups = [...byNote.values()].sort((x, y) => y.amount - x.amount);
      return r;
    };
    const days = Math.round((Date.parse(to + 'T00:00:00Z') - Date.parse(from + 'T00:00:00Z')) / 86400000) + 1;
    const [current, previous] = await Promise.all([build(from, to), build(addDays(from, -days), addDays(from, -1))]);
    return { ...current, days, previous };
  }

  // Totals per day or per month, with empty days filled in as zero, for the charts.
  async function series(from, to, unit) {
    const rows = await entries({ from, to, limit: -1 });
    const size = unit === 'month' ? 7 : 10;
    const points = new Map();
    for (let day = from; day <= to; day = addDays(day, 1)) points.set(day.slice(0, size), { key: day.slice(0, size), revenue: 0, profit: 0, expenses: 0, sales: 0 });
    for (const e of rows) {
      const p = points.get(e.day.slice(0, size));
      if (e.type === 'sale') { p.revenue += e.amount; p.profit += e.amount - e.unit_cost * e.qty; p.sales++; }
      else if (e.type === 'expense') { p.expenses += e.amount; p.profit -= e.amount; }
      else if (e.type === 'damage') p.profit -= e.amount;
    }
    return [...points.values()];
  }
  // The chart line for a period. Under a week is too short to draw, so it shows the 7 days up to the end date.
  async function trend(from, to) {
    if (from > to) [from, to] = [to, from];
    const span = Math.round((Date.parse(to) - Date.parse(from)) / 86400000) + 1;
    const start = span < 7 ? addDays(to, -6) : from;
    const unit = span > 62 ? 'month' : 'day';
    return { from: start, to, unit, widened: span < 7, points: await series(start, to, unit) };
  }

  // ---- Product performance and the monthly goal -----------------------------
  // Plain arithmetic on your own sales, so every number can be traced. Recent = the last `windowDays` days,
  // compared with the same number of days before.
  async function performance(windowDays = 30) {
    const to = today();
    const recent = await profitLoss(addDays(to, 1 - windowDays), to);
    const before = recent.previous;
    const prevBy = new Map(before.products.map((p) => [p.name, p]));
    const nowBy = new Map(recent.products.map((p) => [p.name, p]));
    const active = await products();
    const names = new Set([...nowBy.keys(), ...active.map((p) => p.name)]);
    const stockBy = new Map(active.map((p) => [p.name, p.stock]));
    const totalProfit = recent.products.reduce((n, p) => n + Math.max(0, p.profit), 0);
    const items = [...names].map((name) => {
      const c = nowBy.get(name), b = prevBy.get(name);
      const units = c?.qty ?? 0, revenue = c?.revenue ?? 0, profit = c?.profit ?? 0, prevUnits = b?.qty ?? 0;
      const stockNow = stockBy.get(name) ?? null;
      const perDay = units / windowDays;
      return {
        name, units, revenue, profit, prevUnits, prevProfit: b?.profit ?? 0,
        margin: revenue ? profit / revenue : null,
        share: totalProfit && profit > 0 ? profit / totalProfit : 0,
        change: prevUnits ? (units - prevUnits) / prevUnits : null,
        stock: stockNow, daysOfStock: perDay && stockNow !== null ? stockNow / perDay : null,
        tags: [],
      };
    }).sort((a, b) => b.profit - a.profit || b.units - a.units || a.name.localeCompare(b.name));
    const top = items.find((p) => p.profit > 0);
    for (const p of items) {
      if (p === top) p.tags.push({ label: 'Top earner', kind: 'good' });
      if (!p.prevUnits && p.units) p.tags.push({ label: 'New', kind: 'good' });
      else if (p.change !== null && p.change >= 0.2) p.tags.push({ label: 'Growing', kind: 'good' });
      else if (p.change !== null && p.change <= -0.2) p.tags.push({ label: 'Slowing', kind: 'warn' });
      if (p.margin !== null && p.margin < 0.1) p.tags.push({ label: 'Thin margin', kind: 'warn' });
      if (!p.units && p.stock > 0) p.tags.push({ label: 'Not selling', kind: 'warn' });
      if (p.units && p.daysOfStock !== null && p.daysOfStock < 7) p.tags.push({ label: 'Running low', kind: 'bad' });
    }
    const insights = [];
    if (top) insights.push(`${top.name} earns the most: ${naira(top.profit)} profit, ${Math.round(top.share * 100)}% of the total.`);
    const slow = items.filter((p) => p.change !== null && p.change <= -0.2 && p.prevUnits >= 5).sort((a, b) => a.change - b.change)[0];
    if (slow) insights.push(`${slow.name} is selling ${Math.round(-slow.change * 100)}% fewer units than the ${windowDays} days before.`);
    const grow = items.filter((p) => p.change !== null && p.change >= 0.2 && p.units >= 5).sort((a, b) => b.change - a.change)[0];
    if (grow) insights.push(`${grow.name} is picking up: ${Math.round(grow.change * 100)}% more units than before.`);
    const thin = items.filter((p) => p.margin !== null && p.margin < 0.1 && p.units).sort((a, b) => a.margin - b.margin)[0];
    if (thin) insights.push(`${thin.name} keeps only ${Math.round(thin.margin * 100)}% of its sales as profit. A small price rise would help.`);
    const low = items.filter((p) => p.units && p.daysOfStock !== null && p.daysOfStock < 7);
    if (low.length) insights.push(`${low.map((p) => p.name).join(', ')} will run out within a week at this pace.`);
    const idle = items.filter((p) => !p.units && p.stock > 0);
    if (idle.length) insights.push(`${idle.map((p) => p.name).join(', ')} had no sales in ${windowDays} days but still ${idle.length > 1 ? 'have' : 'has'} stock.`);
    return { windowDays, from: recent.from, to, items, insights, totals: { revenue: recent.revenue, profit: recent.grossProfit, previousProfit: before.grossProfit } };
  }

  const settingGet = async (k) => (await C.settings.findOne({ _id: k }))?.value;
  async function setTarget(amount) {
    const a = money(amount, 'Target');
    if (!a) await C.settings.deleteOne({ _id: 'monthly_profit_target' });
    else await C.settings.replaceOne({ _id: 'monthly_profit_target' }, { _id: 'monthly_profit_target', value: String(a) }, { upsert: true });
    return a;
  }

  // Where this month's profit stands, where it is heading, and what it takes to reach the target.
  async function goal(windowDays = 30) {
    const target = Number((await settingGet('monthly_profit_target')) ?? 0);
    const to = today();
    const [y, m, d] = to.split('-').map(Number);
    const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const daysLeft2 = daysInMonth - d;
    const month = await profitLoss(`${to.slice(0, 8)}01`, to);
    let running = 0; // profit made so far, day by day
    const progress = (await series(`${to.slice(0, 8)}01`, to, 'day')).map((p) => (running += p.profit));
    const base = { target, month: to.slice(0, 7), daysInMonth, daysLeft: daysLeft2, soFar: month.netProfit, progress };
    if (!target) return base;
    const recent = await profitLoss(addDays(to, 1 - windowDays), to);
    const dailyGross = recent.grossProfit / windowDays;
    const dailyCosts = (recent.expenses + recent.damaged) / windowDays;
    const projected = Math.round((month.netProfit + (dailyGross - dailyCosts) * daysLeft2) / 100) * 100; // whole naira
    const remaining = Math.max(0, target - month.netProfit);
    const span = Math.max(1, daysLeft2);
    const neededGross = remaining ? remaining + dailyCosts * daysLeft2 : 0;
    const winners = recent.products.filter((p) => p.profit > 0 && p.qty > 0);
    const winnersProfit = winners.reduce((n, p) => n + p.profit, 0);
    // Keep today's product mix: each product carries the share of profit it carries now.
    const plan = remaining ? winners.map((p) => {
      const units = Math.ceil((neededGross * (p.profit / winnersProfit)) / (p.profit / p.qty));
      return { name: p.name, units, perDay: Math.ceil(units / span), nowPerDay: Math.round((p.qty / windowDays) * 10) / 10, revenue: Math.round(units * (p.revenue / p.qty)) };
    }).sort((a, b) => b.revenue - a.revenue) : [];
    return { ...base, reached: remaining === 0, remaining, projected, onTrack: projected >= target,
      neededGross, neededRevenue: plan.reduce((n, p) => n + p.revenue, 0), plan, hasHistory: winners.length > 0 };
  }

  const close = () => client.close();

  return { db, close, auth, today, products, product, find, addProduct, sell, restock, damage, expense, setPrice, editProduct, removeProduct, restoreProduct,
    entry, entries, voidEntry, restoreEntry, removeCustomer, restoreCustomer, renameCustomer, renameSupplier, trash, purge, undo, summary, profitLoss, customers, receivePayment, statement, suppliers, paySupplier, supplierStatement, removeSupplier, restoreSupplier, stock, projections, trend, performance, goal, setTarget };
}

module.exports = { createInventory, UserError };
