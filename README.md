# Eeman Inc: inventory, accounting & projections

A web dashboard for a bottled-water business. It tracks stock, records sales and costs, shows profit, and forecasts demand.

## You need
- Node.js 22.13 or newer

## Start
1. `npm install`
2. Create a free MongoDB Atlas cluster (or use any MongoDB 6+) and copy its connection string.
3. Copy `.env.example` to `.env`; set `COMPANY_NAME`, `DASHBOARD_PASSWORD` (8+ characters) and add a line `MONGODB_URI=mongodb+srv://...` with your connection string.
4. `npm start`, then open http://localhost:3000 and sign in.

## What it does
Six pages. The period buttons at the top (This year, This month, This week, Yesterday, Today, Custom) run from the longest to the shortest; it opens on This month.
- **Home:** a sales chart for the chosen period, profit, expenses and number of sales, best sellers, your monthly target, money owed both ways, things that need attention, and recent activity. Point at a chart (or focus it and use the arrow keys) to read any day.
- **Record:** one form each for a sale, stock coming in, an expense or a loss. Tick "Not paid in full yet" to sell or buy on credit (needs a customer or supplier name).
- **Stock:** products, quantities, prices and stock value; add, rename, re-price or delete products. **Add product** is also on Home and Record.
- **People:** Customers and Suppliers, each with what is owed, how old it is, a statement, and a Record payment button. Open a statement to **Rename** (balance and history stay) or Delete.
- **Reports:**
  - *Profit & loss* for the chosen period.
  - *Products*: how each product did in the last 30 days against the 30 before (units, change, profit, margin) with tags such as Top earner, Growing, Slowing, Thin margin, Not selling, Running low, plus a short "What stands out" list.
  - *Goal*: set a monthly profit target. It shows progress, where this month is heading at your recent pace, and how many units of each product (and how much in sales) you need to reach it, keeping your usual product mix.
  - *Forecast*: days of stock left, expected sales, what to reorder.
  All of this is plain arithmetic on your own records, so every number can be traced. No data leaves the machine.
- **Activity:** every record, filterable, with CSV export. The **Deleted** view holds anything you delete for 7 days with a Restore button, then it is erased automatically.
- **Deleting:** no confirmation pop-ups. Every delete shows a toast with Undo, and the item stays restorable for 7 days.
- **Notifications:** the bell flags out-of-stock and low products, late customers and supplier bills, and items about to be erased.

## How the figures work
- Gross profit = sales - cost of the goods sold.
- Net profit = gross profit - expenses - damaged goods.
- "Stock bought" is shown separately; it is not an expense until the goods are sold.
- Cost price is averaged when you restock at a new price.
- **Credit sales:** on the sales form, "Amount paid now" left blank means paid in full. Enter 0 or part of the total and the rest goes on the customer's balance (a customer name is required). A credit sale counts as sales and profit on the day of the sale; payments received later only move cash.
- **Supplier credit:** on the stock-received form, "Amount paid now" left blank means the supplier was paid in full. Enter 0 or part of the bill and the rest goes on what you owe (a supplier name is required). The stock is added to your inventory straight away, but it is not an expense: it becomes a cost only when sold, as before. Paying a bill moves cash only and never changes profit. Stock received before this feature existed counts as paid in full.
- A customer's balance = what they bought - what they paid at the time - payments received later. Payments settle the oldest sales (or bills) first. Customers and suppliers are matched by name, ignoring capital letters and extra spaces; the spelling you typed most recently is the one shown.
- **Deleting:** a product must have zero stock to be deleted. If you added one by mistake, delete its stock record in Activity first. Deleting a customer removes their balance from your books but keeps their sales in your profit figures. A deleted product that has sales history stays hidden (not shown anywhere) after its week so old reports still show its name.
- **Restoring:** a deleted sale or stock loss needs enough stock on hand to come back; a deleted payment needs the customer to still owe that much.
- Records are never changed silently; a cancelled record simply stops counting.
- Money is stored in kobo, so totals never drift.

## Settings (`.env`)
`COMPANY_NAME`, `DASHBOARD_PASSWORD`, `TIMEZONE` (default Africa/Lagos), `LOW_STOCK` (default 10), `PORT` (3000), `HOST` (127.0.0.1), `MONGODB_URI` (required), `MONGODB_DB` (default water_inventory).

## Good to know
- **On a phone:** open the site and choose Add to Home Screen (iPhone: Share menu; Android: browser menu) to use it like an app.
- Count each product the way you sell it (pack, bag, dispenser bottle). To sell both packs and singles, add them as two products.
- There is one login: the dashboard password gives full access. Do not share it.
- Back up the MongoDB database regularly; it holds all records.
- To open the dashboard from other devices, set `HOST=0.0.0.0` on a server and put it behind HTTPS.

## Database
Data lives in MongoDB (collections `products`, `entries`, `customer_deletions`, `supplier_deletions`, `settings`, `counters`). The app creates its indexes itself. The old SQLite file is no longer used; if you still have one it is left untouched as a backup, and the app starts with an empty MongoDB.

Writes take turns through a lock kept in the database, so two requests can never sell the same last bottle, even when several copies of the app are running.

## Deploy on Vercel
1. Import the GitHub repo. `vercel.json` already holds the build settings.
2. Project Settings > Environment Variables: add `MONGODB_URI`, `DASHBOARD_PASSWORD` (long and unique: it is the only protection) and `COMPANY_NAME`. `.env` is never uploaded.
3. MongoDB Atlas > Network Access: allow `0.0.0.0/0`. Vercel has no fixed address, so the database password must be strong.
4. Redeploy. Changed variables only apply to new deployments.

Tests start a temporary MongoDB automatically (`mongodb-memory-server`, downloaded on first run). To use your own server instead, set `MONGODB_TEST_URI`; each test uses its own throw-away database.
