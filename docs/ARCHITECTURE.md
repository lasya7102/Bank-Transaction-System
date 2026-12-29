# Architecture

## What Ledger Bank is
A **modular monolith**: one Express process, one MongoDB database, one React app. Modules are folders with clear boundaries, not separate services. For a system where a transfer must change two balances and two ledger entries atomically, one database transaction is far simpler and safer than coordinating microservices.

```
Browser (React) --/api--> Express --> services --> Mongoose --> MongoDB replica set
```

## Layers and their single responsibility
| Layer | Folder | Rule |
|-------|--------|------|
| Routes | `backend/src/routes` | Map URL + method to a controller (and later, middleware). No logic. |
| Controllers | `backend/src/controllers` | Read the request, call ONE service, shape the response. |
| Services | `backend/src/services` | All business and financial logic. The only layer allowed to open a DB session/transaction. |
| Models | `backend/src/models` | Schemas, indexes, constraints. |
| Middleware | `backend/src/middleware` | Cross-cutting: request id, auth, errors. |
| Validators | `backend/src/validators` | Zod schemas for request input. |
| Utils / constants | `backend/src/utils`, `constants` | Pure helpers: money, errors, logger. |
| Jobs | `backend/src/jobs` | Background work (post-commit notifications, recovery sweeps). |

Why services hold the money logic: the same transfer code is called by the API, by tests, and by the reversal flow. If it lived in a controller it could only be exercised through HTTP.

## What exists after Phase 1 (real files)
- `config/env.js`: validates environment variables with Zod at startup. A missing or short JWT secret stops the app, rather than running insecurely.
- `config/db.js`: connects with `maxPoolSize` (connection pooling) and `assertTransactionsSupported()`, which calls `hello` and refuses to start unless a replica set is present.
- `app.js` vs `server.js`: `app.js` builds the Express app and exports it; `server.js` connects the DB and listens. Tests import `app.js` directly with Supertest, so no port is opened.
- `middleware/errorHandler.js`: the only place errors become responses. Every error has the shape `{ success:false, error:{ code, message, details?, requestId } }`. Errors created with `AppError` are *operational* (safe to show). Anything else is a bug: logged in full, reported to the client as a generic 500 so internals never leak.
- `utils/money.js`: converts between rupee strings and integer paise using string parsing and integer math only. `0.1 + 0.2 !== 0.3` in floating point; `10 + 20 === 30` in paise.
- `services/health.service.js` + `/api/health/ready`: opens a real session and runs an empty transaction. A green readiness check means transactions work, not merely that the process is alive.
- Security baseline in `app.js`: Helmet headers, `x-powered-by` removed, CORS restricted to one configured origin with credentials, 10 kb JSON body limit, a general rate limit.

## Added in Phase 2
`authenticate` and `requireRole` middleware, Zod `validate` middleware, per-route rate limiters, `auth`/`user`/`admin` routes, and the `User`, `Session`, `LoginHistory` models. Details: `AUTHENTICATION_AND_SECURITY.md`, `DATABASE_DESIGN.md`.

## Added in Phase 3: account rules
- **Ownership is part of the query**, e.g. `Account.findOne({ _id, user })`. Another user's id returns the same 404 as a missing one, so ids cannot be probed.
- **State rules live in the filter of one atomic update** (`account.service.changeStatus`): "freeze this account IF it is ACTIVE". 10 simultaneous freezes produce one success and nine 409s, with no read-then-write gap. This is the same technique the transfer engine uses for balances.
- Allowed moves: ACTIVE to FROZEN, FROZEN to ACTIVE, ACTIVE or FROZEN to CLOSED. CLOSED is terminal. Closing requires `balance == 0`. A freeze imposed by an admin cannot be lifted by the customer.
- The audit entry is written in the same atomic update (an aggregation-pipeline update reads the true previous status).

## Added in Phase 4: the transfer engine
`transfer.service.js` is the only code that changes a balance. It uses `runTransaction` (bounded retries on transient errors only, commit-uncertainty handling) and two atomic conditional updates (debit and credit) applied in a fixed order. Details and failure table: `MONEY_TRANSFER_FLOW.md`.

## Added in Phase 5: concurrency control
A bounded per-account FIFO queue (`utils/keyedMutex.js`) wraps each transfer's database transaction, `utils/metrics.js` counts attempts, retries and queue waits, and `config/concurrency.js` holds the tunables. The queue is a performance layer; correctness still rests on the conditional update, the transaction and the database constraints. See `CONCURRENCY_AND_RACE_CONDITIONS.md`.

## Added in Phase 6: ledger and reconciliation
`LedgerEntry` (append-only, immutable via schema and model hooks, unique `{account, seq}` and `{transaction, entryType}` indexes) is written inside the transfer transaction. `reconciliation.service.js` compares stored balances with ledger-derived balances at consistent snapshots, records the result in `ReconciliationRun`, and never modifies money or history. Entry points: admin API, `npm run reconcile`. See `DOUBLE_ENTRY_LEDGER.md`.

## Added in Phase 7: idempotency, reversal, recovery
`idempotency.service.js` wraps every money endpoint (key claimed by a unique-index insert; duplicates wait or replay; mismatched reuse is rejected). `reversal.service.js` posts compensating transactions using the same building blocks as transfers (`transfer.service.internals`). `jobs/recovery.js` fails abandoned PENDING rows and finishes stuck idempotency records (periodic and `npm run recover`). Documents: `IDEMPOTENCY.md`, `FAILURE_HANDLING.md`.

## Added in Phase 8: history and statements
`history.service.js` (visibility rules, filters, search, keyset cursor, CSV stream), `statement.service.js` (snapshot read, integrity check, JSON/CSV), `utils/statementPdf.js` (PDF). History is read from the transactions table; statements from the ledger. Documents: `HISTORY_AND_STATEMENTS.md`, `PERFORMANCE_OPTIMIZATION.md`.

## Added in Phase 9: saved recipients and notifications
`beneficiary.service.js` (a contact list guarded by a unique index) and `notification.service.js` (a post-commit outbox: an atomic `notifyPending` flag, background delivery after the commit, a de-duplicating unique key, and the recovery job as the safety net). Account and security alerts are written right after their atomic operation. No queue or broker. Document: `BENEFICIARIES_AND_NOTIFICATIONS.md`.

## Request flow (today)
`Request -> requestId -> helmet -> cors -> json parser -> cookie parser -> rate limit -> /api router -> controller -> service -> response`. Any thrown error, sync or async (via `asyncHandler`), skips to `errorHandler`.

## Frontend structure
`pages/` (screens), `layouts/` (shell), `components/` (reusable pieces), `context/` (theme now; auth later), `services/api.js` (the single Axios client), `hooks/` (data loading), `utils/` (display formatting only). The UI never calculates balances or fees. Money shown on screen always comes from the backend as integer paise.

## Test strategy
Integration tests run against a real MongoDB replica set (`ledger_bank_test`). Mocking the database would make the atomicity and concurrency tests meaningless. `mongoTransactions.test.js` already proves the two facts the whole project relies on: a committed transaction keeps all writes, and an aborted one leaves none.

## Planned modules (not built yet)
Beneficiaries and notifications (9), admin and analytics (10). Each gets its own doc in `docs/` when built.

## Decisions to be ready to explain
1. **Why a monolith?** One transaction boundary, simple debugging, no distributed-transaction problem.
2. **Why a replica set locally?** MongoDB multi-document transactions require the oplog a replica set provides. A single-node replica set is enough for development and tests.
3. **Why integer paise?** Exactness. Rounding errors in money are bugs, not rounding.
4. **Why fail fast at startup?** A bank that discovers it has no transaction support on the first customer transfer has failed in the worst place.
