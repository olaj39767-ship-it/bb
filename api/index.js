// Vercel entry point. Vercel serves public/ itself and sends every /api request here.
// On your own machine the app starts from src/index.js instead.
const config = require('../src/config');
const { createInventory } = require('../src/inventory');
const { createServer } = require('../src/server');

let ready; // kept between requests while this copy stays warm

async function start() {
  const inv = await createInventory({ uri: config.mongoUri, dbName: config.mongoDb, timezone: config.timezone, lowStock: config.lowStock });
  await inv.purge().catch((e) => console.error('Trash cleanup failed:', e.message));
  return createServer({ inv, config });
}

module.exports = async (req, res) => {
  const fail = (error) => { res.statusCode = 503; res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ error })); };
  if (config.password.length < 8) return fail('Setup needed: add DASHBOARD_PASSWORD (8+ characters) in Vercel, then redeploy.');
  if (!config.mongoUri) return fail('Setup needed: add MONGODB_URI in Vercel, then redeploy.');
  let app;
  try { app = await (ready ??= start()); }
  catch (e) {
    ready = undefined; // try again on the next request
    console.error('Could not start:', e.message);
    return fail('Cannot reach the database. Check MONGODB_URI, and Network Access in MongoDB Atlas.');
  }
  return app(req, res);
};
