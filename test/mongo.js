// Test helper: a throw-away MongoDB for the tests. Set MONGODB_TEST_URI to use your own server instead.
const { MongoMemoryServer } = require('mongodb-memory-server');
const { createInventory } = require('../src/inventory');

let server, uri = process.env.MONGODB_TEST_URI;
const opened = [];
let n = 0;

async function startMongo() {
  if (!uri) { server = await MongoMemoryServer.create(); uri = server.getUri(); }
}

// A fresh, empty database for every call.
async function open(options = {}) {
  const dbName = `t${process.pid}_${Date.now()}_${n++}`;
  const inv = await createInventory({ uri, dbName, ...options });
  opened.push(inv);
  return inv;
}

async function stopMongo() {
  for (const inv of opened.splice(0)) { await inv.db.dropDatabase().catch(() => {}); await inv.close().catch(() => {}); }
  await server?.stop();
}

module.exports = { startMongo, stopMongo, open };
