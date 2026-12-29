# Ledger Bank

A digital banking app built to demonstrate reliable money movement: ACID transactions, race-condition
prevention, a double-entry ledger, idempotent APIs and failure recovery.
Modular monolith: React + Vite frontend, Express + Mongoose backend, MongoDB replica set.

> Status: **Phase 9 of 12 complete** (setup, authentication, accounts, money transfers, concurrency control, double-entry ledger, idempotency, reversals, recovery, history and statements, saved recipients, notifications). See `PHASE_PROGRESS.md` for what exists and what does not.

A portfolio banking application (not a real bank): React, Express and MongoDB as a modular monolith.

**Features:** cookie authentication with refresh rotation, accounts, atomic transfers, idempotency keys, double-entry ledger, reconciliation, reversals, crash recovery, statements, saved recipients, notifications, admin tools with an audit log, and a dashboard.

**Settings:** copy `backend/.env.example` to `backend/.env`; each value is validated at startup in `src/config/env.js`. Never commit `.env`.

**Tests:** `cd backend && npm test` (needs the replica set below). On a slow single-CPU machine set `IDEMPOTENCY_WAIT_MS=60000`.

**Known limitations:** the transfer queue is per process; no CSRF token (SameSite plus Origin check); no email, SMS or real deposits; load figures come from a sandbox; not yet deployed.

## Requirements
Node.js 20+, MongoDB 6+ running **as a replica set**.

## 1. Run MongoDB as a replica set
Transactions do not work on a standalone MongoDB. The backend refuses to start if it detects one.

**Option A: local `mongod` (tested in Phase 1)**
```bash
mkdir -p ~/mongo-rs0
mongod --replSet rs0 --dbpath ~/mongo-rs0 --port 27017 --bind_ip 127.0.0.1
# in another terminal, once only:
mongosh --eval "rs.initiate({_id:'rs0',members:[{_id:0,host:'127.0.0.1:27017'}]})"
```
**Option B: Docker** (`docker compose up -d`). The compose file is included but has not been tested yet.

## 2. Backend
```bash
cd backend
cp .env.example .env      # then set two long random JWT secrets (OPENING_BALANCE_PAISE funds demo accounts; use 0 in production)
npm install
npm run dev               # http://localhost:5000
npm test                  # needs the replica set (use a fresh dev database: it must not predate Phase 6); uses the separate ledger_bank_test database
```

## 3. Frontend
```bash
cd frontend
npm install
npm run dev               # http://localhost:5173 (proxies /api to :5000)
```

## See concurrency in action
```bash
cd backend && npm run demo:concurrency   # 100 simultaneous requests: naive approaches vs the real engine (uses a scratch DB)
```

## Check the books
```bash
cd backend && npm run reconcile            # exits 1 if any balance disagrees with the ledger
```

## Upgrading an existing database
```bash
cd backend && npm run sync-indexes   # once, after pulling Phase 8: drops indexes the new ones replace
```

## Recover from a crash
```bash
cd backend && npm run recover     # fails abandoned PENDING transactions, finishes stuck idempotency records (also runs automatically every minute)
```
Every money request must send an `Idempotency-Key` header (see `docs/IDEMPOTENCY.md`).

## Create an admin
```bash
cd backend && ADMIN_EMAIL=you@example.com ADMIN_PASSWORD='StrongPass1' npm run create-admin
```

## Documentation
Start with `docs/ARCHITECTURE.md`, then `DATABASE_DESIGN.md`, `AUTHENTICATION_AND_SECURITY.md` and `MONEY_TRANSFER_FLOW.md`, `CONCURRENCY_AND_RACE_CONDITIONS.md`, `DOUBLE_ENTRY_LEDGER.md`, `IDEMPOTENCY.md`, `FAILURE_HANDLING.md`, `HISTORY_AND_STATEMENTS.md`, `BENEFICIARIES_AND_NOTIFICATIONS.md` and `API_DOCUMENTATION.md`. More documents are added phase by phase.

## Load test and deployment
`cd backend && npm run load` (drops the `ledger_bank_load` database). Deployment: [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).
