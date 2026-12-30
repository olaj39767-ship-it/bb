const path = require('node:path');
const fs = require('node:fs');

const root = path.join(__dirname, '..');
const envFile = path.join(root, '.env');
if (fs.existsSync(envFile)) process.loadEnvFile(envFile);

module.exports = {
  companyName: process.env.COMPANY_NAME || 'My Water Company',
  timezone: process.env.TIMEZONE || 'Africa/Lagos',
  password: process.env.DASHBOARD_PASSWORD || '',
  port: Number(process.env.PORT || 3000),
  host: process.env.HOST || '127.0.0.1',
  mongoUri: process.env.MONGODB_URI || '',
  mongoDb: process.env.MONGODB_DB || 'water_inventory',
  trustProxy: Boolean(process.env.VERCEL),
  lowStock: Number(process.env.LOW_STOCK || 10),
};
