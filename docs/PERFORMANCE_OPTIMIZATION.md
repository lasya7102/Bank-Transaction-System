# Performance optimization

**Status: partial.** This document records the performance decisions made so far and the *query-plan* measurements behind them. The load tests (average and P95 latency, throughput, error rate under concurrent users) are part of Phase 12 and are **not** reported here. Nothing in this file is a claim about how many users the system supports.

## Principles used
1. Never compromise financial consistency for speed (see `CONCURRENCY_AND_RACE_CONDITIONS.md`).
2. Make the database do less work, not the application more: right indexes, bounded pages, streaming.
3. Measure with the database's own `explain` before and after, and put the measurement in a test so it cannot silently regress.

## Connection pooling
`config/db.js` sets `maxPoolSize` (`MONGO_MAX_POOL_SIZE`, default 50). Each concurrent request, and each open database transaction, uses a pooled connection; an unbounded pool would let a burst of requests exhaust the database's connection limit, while a pool that is too small makes requests wait. The per-account queue (Phase 5) also caps how many transfers hit one hot account at a time. The right size is a Phase 12 measurement.

## Indexes (and why each exists)
| Index | Serves |
|---|---|
| `accounts {accountNumber}` unique | recipient lookup by number |
| `accounts {user, status, createdAt}` | "my accounts" |
| `transactions {reference}` unique | detail by reference, anchored prefix search |
| `transactions {fromUser, createdAt:-1, _id:-1}`, `{toUser, ...}` | history pages: keyset order served by the index; `_id` last so ties are ordered too |
| `transactions {fromAccount, createdAt:-1, _id:-1}`, `{toAccount, ...}` | history of one account |
| `transactions {initiatedBy, idempotencyKey}` unique partial | idempotency guarantee |
| `transactions {reversalOf}` unique partial (COMPLETED) | one reversal per transaction |
| `transactions {status, createdAt}` | recovery sweeper, "failed transactions" |
| `ledgerentries {account, seq}` unique | gap-free ledger, ledger pages by `seq` |
| `ledgerentries {account, createdAt, seq}` | statements for a date range |
| `ledgerentries {transaction, entryType}` unique | one debit and one credit per transaction |
| `idempotencykeys {user, key}` unique, TTL on `expiresAt` | the idempotency lock, expiry |

Indexes replaced in Phase 8 (`{fromUser, createdAt}` became `{fromUser, createdAt, _id}`): Mongoose creates new indexes automatically but never drops old ones, so run `npm run sync-indexes` once after upgrading an existing database.

## Pagination
Keyset (cursor) paging for history and the ledger; `limit` is capped at 100. Measured with `explain` on 20,000 transactions (10,000 belonging to the user):

| Query | Documents examined |
|---|---|
| History, first page | 21 |
| History, page at row 5,000 | 22 |
| History, page at row 9,970 | 22 |
| The same page with offset (`skip`) paging | 9,991 |
| Money out only / one account / one-day window / status filter | 21 each |
| Sort by amount (no amount index) | 10,000 (the user's own rows only) |

Test coverage: `history.test.js` ("efficiency (query plans)") asserts no collection scan and a bounded number of documents examined on 6,000 + 6,000 seeded rows, for the first page, a page 5,000 rows deep, direction, one account, status/type, reference search, date windows and amount sort.

*A measurement mistake worth remembering:* my first scratch measurement reported 20,000 documents examined for every query, which is a full scan. Cause: after `dropDatabase()` Mongoose does not rebuild indexes on its own, so the script had run without any. The test suite builds its indexes on a fresh database and was unaffected. The lesson is to look at the `explain` output, not just that a query "works".

## Response size and rendering
- Lists return a page (20 by default) of lean documents with only the fields the screen needs; internal ids of other users are never included.
- Exports and statements are **streamed** from a database cursor in batches (CSV 500 rows at a time; PDF row by row), so memory use does not depend on history size. Statements are capped at 5,000 entries.
- The frontend debounces the search box (350 ms) and ignores answers to requests that were superseded, so typing sends one request and an older response cannot overwrite a newer one. Totals are requested only for the first page.

## Rate limits that protect performance
Login, transfer, recipient lookup and export endpoints have per-user (or per-IP for login) limits; exports are 10 a minute because generating a PDF is comparatively expensive.

## Not measured yet (Phase 12)
Average and P95 response time, requests per second and error rate under load for login, transfers, history and statements; the effect of `MONGO_MAX_POOL_SIZE`; transfer throughput on many different accounts versus one hot account across several server processes.

## Load test (`npm run load`)
One 1-CPU sandbox, single-node MongoDB 8.3.18; client, API and database share the machine. Rate limits off. Behaviour, not capacity.

| Scenario | Concurrent | P50 ms | P95 ms | P99 ms | Req/s | Result |
|---|---:|---:|---:|---:|---:|---|
| Hot account | 10 | 447 | 616 | 616 | 16 | all 201 |
| Separate pairs | 10 | 462 | 498 | 498 | 20 | all 201 |
| Hot account | 50 | 1518 | 2120 | 2166 | 23 | all 201 |
| Separate pairs | 50 | 1403 | 1789 | 1801 | 28 | all 201 |
| Hot account | 100 | 2629 | 3657 | 3764 | 26 | all 201 |
| Separate pairs | 100 | 2084 | 2817 | 2856 | 35 | all 201 |
| Hot account | 200 | 4171 | 5947 | 6095 | 33 | all 201 |
| Separate pairs | 200 | 3918 | 5750 | 5846 | 34 | all 201 |

After the run: money conserved, no negative balance, nothing PENDING, two ledger entries per completed transfer, deep reconciliation CLEAN (720 transfers). Memory at the end of the run (RSS): 226 MB.

- Each burst fires all requests at once, so latency is mostly waiting in line and grows with burst size.
- The per-account queue is per process. With several API instances the database still protects money, but write conflicts and retries return.
- Not measured: duplicate-key load, retries, queue wait time, connection pool, multiple instances.

### Duplicates and two processes (same sandbox, one run)
- 10 keys sent 20 times each at once: 200 x 201, exactly 10 transfers.
- Two API processes, one hot account, 100 concurrent: 99 x 201, 1 x 503 (refused, no money moved). The queue is not shared, so database conflicts and retries return. Retry counts were not recorded.
- Money conserved, no negative balance, nothing PENDING, two ledger entries per completed transfer.
