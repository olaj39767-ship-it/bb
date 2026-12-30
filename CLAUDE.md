# Water Inventory — Claude Code Guide

## Stack & Runtime
- **Runtime:** Node.js `>=22.13`
- **Database:** MongoDB via the `mongodb` driver (`MONGODB_URI`, `MONGODB_DB` in `.env`). Money is integer kobo; ids are integers kept in `_id`.
- **Architecture:**
  - `src/inventory.js` — MongoDB queries, stock mutations, and business logic (includes `performance()`, `goal()` and party renaming)
  - `src/server.js` — Password-protected web dashboard & HTTP routes
  - `src/config.js` & `src/util.js` — Environment config and shared helpers
  - `src/index.js` starts the app locally; `api/index.js` + `vercel.json` run it on Vercel (keep no state in memory between requests)
  - `public/` — Dashboard frontend assets
  - `test/` — Test suites (`inventory.test.js`, `server.test.js`)

## Commands
- **Run tests:** `npm test` (runs `node --test test/*.test.js`)
- **Start app:** `npm start`

## Coding & Style Rules
- **Keep the database safe:** Never bypass `src/inventory.js` for raw DB writes. Everything there is async; any change that reads before it writes must run inside `tx()` (a write lock shared by all running copies). Never nest `tx()` calls.
- **Auth boundary:** Keep every `/api` route behind the login check in `src/server.js`.
- **Node 22 idioms:** Prefer built-in Node APIs (`node:test`, `node:assert`, the `mongodb` driver) over adding new npm dependencies unless asked.
- **Minimal diffs:** Edit only the files required for the task; do not reformat unrelated code or touch `.env`.
- **Verification:** Always run `npm test` after modifying anything in `src/`.

## Token Discipline
- Never read `node_modules/`, `.wwebjs_cache/`, or `data/`. Tests use a temporary MongoDB (`test/mongo.js`).
- Suggest `/clear` when switching to an unrelated task.
