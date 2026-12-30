const path = require('node:path');
const crypto = require('node:crypto');
const express = require('express');
const { UserError } = require('./inventory');
const { addDays, parseDate, parseAmount, parseQty } = require('./util');

const SESSION_MS = 7 * 24 * 3600 * 1000;
const BY = 'dashboard';

function createServer({ inv, config }) {
  const app = express();
  const hash = (s) => crypto.createHash('sha256').update(String(s)).digest();
  // Only a hash is stored. Including the password means changing it signs everyone out.
  const sessionId = (token) => crypto.createHmac('sha256', config.password).update(token).digest('hex');
  // Vercel sits in front of the app and sets the visitor's real address itself.
  if (config.trustProxy) app.set('trust proxy', true);

  app.use(express.json({ limit: '10kb' }));
  app.use(express.static(path.join(__dirname, '..', 'public')));

  app.post('/api/login', async (req, res) => {
    if (await inv.auth.countTry(req.ip) > 5) return res.status(429).json({ error: 'Too many tries. Wait 5 minutes.' });
    if (!crypto.timingSafeEqual(hash(req.body?.password), hash(config.password))) return res.status(401).json({ error: 'Wrong password' });
    await inv.auth.clearTries(req.ip);
    const token = crypto.randomBytes(32).toString('hex');
    await inv.auth.addSession(sessionId(token), SESSION_MS);
    res.cookie('sid', token, { httpOnly: true, sameSite: 'strict', secure: req.secure || req.get('x-forwarded-proto') === 'https', maxAge: SESSION_MS });
    res.json({ ok: true });
  });

  app.use('/api', async (req, res, next) => {
    const token = /(?:^|;\s*)sid=([a-f0-9]+)/.exec(req.headers.cookie ?? '')?.[1];
    if (!token || !(await inv.auth.hasSession(sessionId(token)))) return res.status(401).json({ error: 'Please log in' });
    next();
  });

  // A named period is worked out here, in the company's own timezone, so the page needs only one request.
  const range = (query) => {
    const today = inv.today();
    const weekday = (new Date(`${today}T00:00:00Z`).getUTCDay() + 6) % 7; // Monday = 0
    const named = {
      year: [`${today.slice(0, 4)}-01-01`, today], month: [`${today.slice(0, 8)}01`, today], week: [addDays(today, -weekday), today],
      yesterday: [addDays(today, -1), addDays(today, -1)], today: [today, today],
    };
    if (Object.hasOwn(named, query.period ?? '')) return named[query.period];
    const from = parseDate(query.from ?? '', today) ?? today;
    return [from, parseDate(query.to ?? '', today) ?? from];
  };

  app.get('/api/state', async (req, res) => {
    let [from, to] = range(req.query);
    if (from > to) [from, to] = [to, from];
    const today = inv.today();
    const [projections, summary, pnl, customers, suppliers, trash, stock, history, goal, performance, trend] = await Promise.all([
      inv.projections(), inv.summary(from, to), inv.profitLoss(from, to), inv.customers(), inv.suppliers(), inv.trash(), inv.stock(),
      inv.entries({ from, to, limit: 300 }), inv.goal(), inv.performance(), inv.trend(from, to),
    ]);
    res.json({
      company: config.companyName,
      today, yesterday: addDays(today, -1),
      summary, pnl, customers, suppliers, trash, stock,
      history: history.map((e) => ({
        ...e,
        by: e.by === BY ? 'Dashboard' : /^\d{10,15}$/.test(e.by) ? 'Team member' : e.by,
      })),
      projections, goal, performance, trend,
    });
  });

  const num = (v, parse, label) => {
    const n = parse(v);
    if (n === null) throw new UserError(`${label} is not a valid number.`);
    return n;
  };
  const optional = (v, label) => (v === undefined || v === '' ? undefined : num(v, parseAmount, label));
  const qty = (v) => num(v, parseQty, 'Quantity');

  const actions = {
    addProduct: (b) => inv.addProduct({ name: b.name, cost: num(b.cost, parseAmount, 'Cost'), price: num(b.price, parseAmount, 'Price'), qty: Number(b.qty || 0) }, BY),
    sell: (b) => inv.sell({ productId: Number(b.productId), qty: qty(b.qty), price: optional(b.price, 'Price'), customer: b.customer, paid: optional(b.paid, 'Amount paid') }, BY),
    payment: (b) => inv.receivePayment({ customer: b.customer, amount: num(b.amount, parseAmount, 'Amount'), note: b.note }, BY),
    restock: (b) => inv.restock({ productId: Number(b.productId), qty: qty(b.qty), cost: optional(b.cost, 'Cost'), supplier: b.supplier, paid: optional(b.paid, 'Amount paid') }, BY),
    supplierPayment: (b) => inv.paySupplier({ supplier: b.supplier, amount: num(b.amount, parseAmount, 'Amount'), note: b.note }, BY),
    removeSupplier: (b) => inv.removeSupplier(b.name),
    restoreSupplier: (b) => inv.restoreSupplier(b.name),
    damage: (b) => inv.damage({ productId: Number(b.productId), qty: qty(b.qty), note: b.note }, BY),
    expense: (b) => inv.expense({ amount: num(b.amount, parseAmount, 'Amount'), note: b.note }, BY),
    setPrice: (b) => inv.setPrice(Number(b.productId), b.field, num(b.value, parseAmount, 'Price')),
    editProduct: (b) => inv.editProduct(Number(b.productId), { name: b.name, price: optional(b.price, 'Selling price'), cost: optional(b.cost, 'Cost price') }),
    removeProduct: (b) => inv.removeProduct(Number(b.productId)),
    void: (b) => inv.voidEntry(Number(b.id)),
    restoreRecord: (b) => inv.restoreEntry(Number(b.id)),
    restoreProduct: (b) => inv.restoreProduct(Number(b.productId)),
    removeCustomer: (b) => inv.removeCustomer(b.name),
    renameCustomer: (b) => inv.renameCustomer(b.name, b.to),
    renameSupplier: (b) => inv.renameSupplier(b.name, b.to),
    setTarget: (b) => inv.setTarget(optional(b.amount, 'Target') ?? 0),
    restoreCustomer: (b) => inv.restoreCustomer(b.name),
  };

  app.post('/api/action', async (req, res) => {
    const run = Object.hasOwn(actions, req.body?.action) && actions[req.body.action];
    if (!run) return res.status(400).json({ error: 'Unknown action' });
    try { await run(req.body); res.json({ ok: true }); }
    catch (e) {
      if (!(e instanceof UserError)) throw e;
      res.status(400).json({ error: e.message });
    }
  });

  app.get('/api/customer', async (req, res) => {
    try { res.json(await inv.statement(String(req.query.name ?? ''))); }
    catch (e) {
      if (!(e instanceof UserError)) throw e;
      res.status(404).json({ error: e.message });
    }
  });

  app.get('/api/supplier', async (req, res) => {
    try { res.json(await inv.supplierStatement(String(req.query.name ?? ''))); }
    catch (e) {
      if (!(e instanceof UserError)) throw e;
      res.status(404).json({ error: e.message });
    }
  });

  app.get('/api/export.csv', async (req, res) => {
    const [from, to] = range(req.query);
    // Quote every cell and defuse values a spreadsheet would run as formulas
    const cell = (v) => { let s = String(v ?? ''); if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; return `"${s.replace(/"/g, '""')}"`; };
    const rows = (await inv.entries({ from, to, limit: -1 })).reverse()
      .map((e) => [e.id, e.day, e.type, e.product, e.qty || '', e.amount / 100, ['sale', 'restock'].includes(e.type) ? e.paid / 100 : '', e.customer || e.supplier, e.note, e.by].map(cell).join(','));
    res.attachment(`records_${from}_to_${to}.csv`).send(['ID,Date,Type,Product,Qty,Amount (NGN),Paid at the time (NGN),Customer / supplier,Note,By', ...rows].join('\n'));
  });

  return app;
}

module.exports = { createServer };
