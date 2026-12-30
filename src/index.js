const config = require('./config');
const { createInventory } = require('./inventory');
const { createServer } = require('./server');

if (config.password.length < 8) {
  console.error('Set DASHBOARD_PASSWORD (at least 8 characters) in the .env file.');
  process.exit(1);
}
if (!config.mongoUri) {
  console.error('Set MONGODB_URI (your MongoDB connection string) in the .env file.');
  process.exit(1);
}

async function main() {
  const inv = await createInventory({ uri: config.mongoUri, dbName: config.mongoDb, timezone: config.timezone, lowStock: config.lowStock });
  // Erase anything that has sat in the trash for more than a week
  const purge = () => inv.purge().catch((e) => console.error('Trash cleanup failed:', e));
  await purge();
  setInterval(purge, 3600 * 1000).unref();

  const app = createServer({ inv, config });
  const server = app.listen(config.port, config.host, (err) => {
    if (err) throw err;
    console.log(`Dashboard: http://${config.host === '0.0.0.0' ? 'localhost' : config.host}:${config.port}`);
  });
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => server.close(async () => { await inv.close(); process.exit(0); }));
}

main().catch((e) => { console.error('Could not start:', e.message); process.exit(1); });
