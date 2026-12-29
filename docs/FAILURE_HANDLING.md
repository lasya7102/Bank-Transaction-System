# Failure handling and recovery (Phases 4, 5, 7)

## Principles
1. **Money moves only inside one database transaction** (balances, ledger entries, and `PENDING -> COMPLETED` together). There is no state in which money has moved but the record says otherwise.
2. **Every attempt leaves a record.** A durable `PENDING` row exists before money can move; it ends `COMPLETED` or `FAILED`, with a reason.
3. **Never guess.** If we do not know whether a commit happened, we read the stored status; if that is undecided we say so (503) and keep the key so the client can ask again.
4. **Recovery is conditional updates, never blind ones.** Every recovery write says "only if it is still in state X", so a recovery process and a live request cannot both win.

## Transaction states
`PENDING -> COMPLETED`, `PENDING -> FAILED`, `COMPLETED -> REVERSED`. Nothing else is legal (`utils/transactionState.js`, enforced in code and tested with 11 illegal transitions). `FAILED` and `REVERSED` are terminal.

## Where can the process die? (and what happens)
| # | Moment | State left behind | Money | What fixes it |
|---|---|---|---|---|
| 0 | Before the idempotency key is claimed | nothing | untouched | The client simply retries |
| 1 | Key claimed (`PROCESSING`), no transaction row yet | record only | untouched | Retry waits; after `IDEMPOTENCY_STALE_MS` (60 s) a retry takes over, or the sweeper releases the record. Runs exactly once |
| 2 | `PENDING` row written, money transaction not committed | `PENDING` row (+ possibly an open database transaction MongoDB will abort) | **untouched**: nothing commits without the `PENDING -> COMPLETED` write | The sweeper marks it `FAILED / ABANDONED` after `PENDING_STALE_MS` (5 min). A retry with the same key then gets that final answer (409 `ABANDONED`); a new key makes a new attempt |
| 3 | During the commit call | unknown | all or nothing | The service reads the row: `COMPLETED` -> success; `FAILED` -> failure; still `PENDING` -> 503 `TRANSFER_STATUS_UNKNOWN`, key `UNCERTAIN`; retries get the same 503 until the sweeper settles it |
| 4 | After commit, before the response is stored | `COMPLETED` row + ledger, record `PROCESSING` | moved once | A retry rebuilds the identical answer from the database and stores it |
| 5 | After the response is stored, before the client gets it | everything final | moved once | A retry gets the stored answer (`Idempotent-Replayed: true`) |
| 5b | After the commit, before the notification was written | `COMPLETED` row with `notifyPending: true` | moved once | The recovery job writes the owed notification (de-duplicated, so never twice). Tested, including with a real `kill -9` |
| 6 | Client or network failure | any | moved at most once | Same as 4 and 5 |

## Failures while a request runs
| Failure | Handling |
|---|---|
| Insufficient funds, frozen/closed account, closed recipient | Business rule inside the transaction: aborted, row `FAILED` with code and reason (422 / 409) |
| Write conflict with another transaction | `TransientTransactionError`: database aborted it, safe to rerun; at most 6 attempts with jittered backoff; then 503 `CONTENTION` |
| Queue full or waited too long for an account | 503 `BUSY` + `Retry-After`; row `FAILED(BUSY)` |
| Unexpected exception mid-transaction | Rolled back; row `FAILED(INTERNAL_ERROR)`; client sees a generic 500 |
| Failing to record the failure itself | Logged; the row stays `PENDING` and the sweeper fails it later; the original error still reaches the client |
| `PENDING -> COMPLETED` finds the row already `FAILED` (sweeper won the race) | 409 `TRANSACTION_NOT_PENDING`; the whole money transaction rolls back |

## The recovery job (`jobs/recovery.js`)
Runs every `RECOVERY_INTERVAL_MS` (60 s; `0` disables) in each server process, and on demand with `npm run recover`.
1. **Abandoned `PENDING` rows** older than `PENDING_STALE_MS` -> `FAILED / ABANDONED`.
   *Why this is safe:* a row still `PENDING` has not moved money (see principle 1). If the original request is merely slow and still running, the sweeper's conditional update and the request's own `PENDING -> COMPLETED` update compete on the same row; the database lets exactly one win, and if the sweeper wins the request's whole transaction rolls back. Tested in two ways: 15 randomized races (every outcome is either "completed with money moved and two ledger entries" or "failed with nothing moved") and a deterministic test where the row completes between the sweeper's read and its write.
2. **Idempotency records** stuck `PROCESSING`/`UNCERTAIN`: finalised when their transaction is final, released when no transaction exists, left alone when the transaction is still `PENDING`.
3. **Bounded waiting.** If an orphaned open database transaction still holds a row, the sweeper waits at most 1 s (`maxTimeMS`), defers that row, and stops the pass after 3 locked rows in a row. The next sweep retries. Safe to run in several processes at once.

## Reversals (compensating transactions)
Completed transfers are never edited or deleted. `POST /api/admin/transactions/:id/reverse` (ADMIN, idempotent) posts a **new** `REVERSAL` transaction that moves the amount back, two **new** ledger entries, and flips the original to `REVERSED`, all in one database transaction. Rules: the receiver may be frozen (a bank action) but must hold the money: if it was spent the reversal is **refused** (409 `REVERSAL_INSUFFICIENT_FUNDS`), because the system never overdraws; a closed sender cannot be credited; a reversal, a failed or pending transaction, and an account closure cannot be reversed; only one reversal per original (the atomic `COMPLETED -> REVERSED` flip, plus a unique partial index). Details: `DOUBLE_ENTRY_LEDGER.md`.

## A real crash drill (kill -9) and what it taught
The test suite simulates crashes. I also ran the real server, fired 150 concurrent transfers at it, and `kill -9`'d it mid-flight, repeatedly, then ran recovery and a deep reconciliation:

| Run | State right after the crash | Recovery | Result |
|---|---|---|---|
| Timing too late to catch anything | all complete | nothing to do | CLEAN |
| Kill during load (run A) | 1 completed, **10 PENDING**, 13 idempotency records | 10 failed, 10 finalised, 2 released | CLEAN, balances 9,950 + 10,050 = 20,000 |
| Kill during load (run B, after the fix below) | 4 completed, **25 PENDING**, 32 idempotency records | 25 failed, 25 finalised, 3 released, in the first sweep | CLEAN, balances 9,800 + 10,200 = 20,000 |

Findings, in the order I hit them:
- My first drills showed exactly 30 completions regardless of timing. That was the per-user rate limit (30 transfers a minute) rejecting the rest with 429, so little reached the engine. I ran later drills with `NODE_ENV=test` (which disables rate limiting, as the tests do).
- **Real bug found: recovery (and any server start) hung for about 60 seconds after a crash.** Cause: at startup `connectDB` ran `collMod` to (re)apply the balance validator. `collMod` needs an exclusive lock and waits behind open transactions, including ones a killed server left open (MongoDB aborts those itself after about 60 s). Confirmed with a probe. Fixed: the validator is now applied only when it differs from the stored one. Tested, including with a real open transaction (and the old behaviour fails that test).
- The sweeper's bounded wait (above) was added after the first symptom. After the fix the live drill showed the sweeper was not blocked, so that protection is validated with a simulated orphaned transaction in the tests, not by the live drill.
- Operationally: a crashed process's open transactions can keep locks on the accounts they touched until MongoDB aborts them (`transactionLifetimeLimitSeconds`, default 60). During that time transfers touching those accounts can return 503 `CONTENTION`. Lowering that server setting shortens the window. I did not measure this end to end.

## Limits
- Recovery thresholds are time-based: with the defaults a crashed attempt stays `PENDING` for up to 5 minutes, and retries in that window are told to wait (409 `REQUEST_IN_PROGRESS`) rather than being answered. Lower `PENDING_STALE_MS` only if no legitimate transfer can take that long (lock wait is at most 15 s plus retries).
- One `PENDING`/`FAILED` row per attempt is kept forever; there is no retention policy yet.
- No admin screen for stuck transactions yet (Phase 10); `npm run recover` and the database are the tools.
- The kill -9 drill is a manual procedure (script not shipped); the automated tests simulate each crash point instead.

## How to test
`npm test`: `recovery.test.js` (7), `idempotency.test.js` (crash points), `reversal.test.js` (8), `dbValidators.test.js` (3), plus `transfer.test.js` rollback/uncertain-commit tests. Manual: start the server with `NODE_ENV=test`, fire many concurrent transfers with fresh keys, `kill -9` it, then `PENDING_STALE_MS=1 IDEMPOTENCY_STALE_MS=1 npm run recover` and `npm run reconcile -- --deep` (expect `CLEAN`).
