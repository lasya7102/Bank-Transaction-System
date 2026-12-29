# Idempotency (Phase 7)

## The problem
A user sends Rs 2,000. The server debits and credits correctly, but the network drops before the response arrives. The app shows "something went wrong"; the user (or the app's retry logic) sends it again. Without protection the money moves twice.

**Idempotent** means: doing the same operation several times has the same effect as doing it once. Ledger Bank makes every money-moving request idempotent with a client-supplied **Idempotency-Key**.

## How a client uses it
- Every money-moving request (`POST /api/transfers`, `POST /api/accounts/:id/close-and-sweep`, `POST /api/admin/transactions/:id/reverse`) **must** carry `Idempotency-Key: <16-64 chars of letters, digits, - or _>` (a UUID is ideal). A missing or malformed key is a 400.
- Generate **one key per intended operation**. Reuse it for every retry of that operation. Use a **new** key for a new, deliberate attempt. The React app does exactly this (`pages/Transfer.jsx`): the key is created when the user confirms, kept while the result is uncertain (the "Check status" button re-sends with the same key), and dropped after any definite answer.
- A response header `Idempotent-Replayed: true` marks an answer that was stored from an earlier request.

## What the server does (by situation)
| Situation | Result |
|---|---|
| First request with this key | Runs once. Answer stored. `Idempotent-Replayed: false` |
| Same key and same request again (after success) | The **stored original answer** (same status, body, reference), `Idempotent-Replayed: true`. No money moves |
| Same key, same request, **while the first is still running** | The duplicate **waits** (up to `IDEMPOTENCY_WAIT_MS`, 10 s) and then returns the first request's answer. If it is still running: 409 `REQUEST_IN_PROGRESS` with `Retry-After: 1`; retry with the same key |
| Same key, **different** request (amount, recipient, account, description, or a different operation) | 422 `IDEMPOTENCY_KEY_REUSED`. Nothing happens |
| Request fails validation **before** anything is recorded (bad amount, unknown recipient...) | The error is returned and the key is **released**, so the corrected request can reuse it |
| Request fails **after** a transaction row exists (insufficient funds, frozen account, busy...) | That failure is the key's **final** answer and is replayed on retry. To try again the client uses a **new** key |
| Commit result unknown | 503 `TRANSFER_STATUS_UNKNOWN`. The key is kept (`UNCERTAIN`). A retry with the same key is told the same until the sweeper settles it, then gets the final answer |
| The server crashed mid-way | See `FAILURE_HANDLING.md`. In every case a retry with the same key either completes exactly once or returns the true outcome |

**Why a failure after the transaction row exists is final.** The row represents a real attempt, with a reference and an audit trail. Letting the same key silently start a *second* attempt would blur "one key = one financial operation". A deliberate retry (new key) is a visible, separate attempt. Pre-validation errors are different: nothing was recorded, so nothing is lost by freeing the key.

## Design: two independent layers
1. **The idempotency record** (`models/IdempotencyKey.js`, `services/idempotency.service.js`). One document per `(user, key)` with `operation`, a SHA-256 `requestHash` of the *normalised* request, a `status` (`PROCESSING`, `COMPLETED`, `UNCERTAIN`), the stored `responseStatus`/`responseBody`, and an `expiresAt` 24 hours after creation (TTL index deletes it). The **unique index on `{user, key}` is the lock**: among N simultaneous first requests exactly one insert succeeds, and only that request runs the money operation. The others see the duplicate-key error, read the record and wait or replay.
2. **The transaction row itself** (`models/Transaction.js`). Every transaction stores `initiatedBy` and `idempotencyKey`, and a **partial unique index on `{initiatedBy, idempotencyKey}`** means the *database* refuses a second transaction for the same user and key, even if layer 1 were bypassed, expired or buggy. A duplicate there is mapped to 409 `IDEMPOTENCY_KEY_REUSED`.

Layer 2 is what makes the guarantee hold in edge cases: a key reused after its 24-hour record expired, a "takeover" racing a slow original, a bug in the wrapper. Tested explicitly.

**Normalised request (the fingerprint).** `"2000"` and `"2000.00"` are the same amount; description is trimmed; object field order does not matter (canonical JSON). The fingerprint is computed *before* the record is created, so an invalid amount never creates one.

**Rebuilding an answer from the database.** If the process died after the money committed but before the response was stored, the record stays `PROCESSING`. A retry looks up the transaction row by `(user, key)`: `COMPLETED` means the original answer is reconstructed (including the balance after the debit, read back from the ledger entry), `FAILED` means the original error is reconstructed from the recorded failure code. The answer is stored and replayed from then on.

## Files
`models/IdempotencyKey.js`, `services/idempotency.service.js` (`run`, `requireKey`, `hashRequest`), `controllers/transfer.controller.js` and `controllers/ledger.controller.js` (use `run`), `services/transfer.service.js` (`transferFingerprint`, `sweepFingerprint`, `resolveByKey`, `responseFor`, `createPending`), `models/Transaction.js` (fields and indexes), `jobs/recovery.js` (stuck records), `tests/idempotency.test.js`.

Configuration: `IDEMPOTENCY_WAIT_MS` (10000), `IDEMPOTENCY_STALE_MS` (60000: after this, a record whose owner never created a transaction can be taken over).

## Failure modes
| What can go wrong | Handling |
|---|---|
| Two first requests at once | Unique index: one wins, the other waits and replays |
| Owner dies before creating a transaction | After `IDEMPOTENCY_STALE_MS` one caller atomically takes over (`findOneAndUpdate` on the `lockedAt` value it saw); the sweeper also releases the record. If the "dead" owner was only slow and both proceed, the transaction-row unique index lets only one create a transaction |
| Owner dies after the transaction started | The transaction row (found by key) decides: wait while `PENDING`, replay when final; the sweeper fails abandoned `PENDING` rows |
| Storing the response fails | Not fatal: the record stays `PROCESSING` and the answer is rebuilt from the database on the next retry |
| Record expired (24 h) | The key is "new" to layer 1 but layer 2 refuses a second transaction (409) |
| Wrong key reuse (a client bug) | 422 with no side effects |

## Limits (be honest in interviews)
- Idempotency is applied to the three money-moving endpoints. Other writes (for example `POST /api/accounts` creating an account) are **not** idempotent: a blind retry would create a second account.
- Keys are scoped per user; they protect honest clients from their own retries. They are not an authorization mechanism.
- A replayed answer shows the state **at the time of the original request** (for example `fromBalanceAfter`); an answer rebuilt after a crash also lacks error `details` such as `availableToTransfer`.
- The 24-hour window is a policy; after it the second line of defence (the transaction index) still prevents a duplicate for the same key, but the client receives a 409 rather than the original response.
- Waiting duplicates hold a connection for up to 10 s; this is bounded and polled every 50 ms.

## How to test
`npm test` (`tests/idempotency.test.js`, 20 tests): header validation; 10 sequential duplicates (spec test 5) and 10 simultaneous duplicates (spec test 6) produce one financial operation with identical answers; a 100-request storm (20 keys x 5 simultaneous); key misuse; stored vs rebuilt answers; crash after commit; crash after PENDING; uncertain commits both ways; database-level guarantees (raw duplicate inserts refused, TTL index, key reuse after record loss). Manual:
```bash
KEY=$(uuidgen)
curl -b cookies -H "Content-Type: application/json" -H "Idempotency-Key: $KEY" -X POST localhost:5000/api/transfers -d '{"fromAccountId":"...","toAccountNumber":"...","amount":"2000"}'
# repeat the exact command: same body, header Idempotent-Replayed: true, balance moved once
# change the amount, keep the key: 422 IDEMPOTENCY_KEY_REUSED
```
Deliberate breakages, all caught: hash check removed (3 tests fail), a failed-validation request keeping its key (1), stored responses never replayed (1), transaction rows not remembering the key (5).

## Interview answer in one breath
"The client sends a unique key with each money request. I claim the key with a unique-index insert, so only one of several simultaneous duplicates runs the transfer; the rest wait and get the stored answer. The key is tied to a hash of the request, so reusing it for something different is rejected. As a second line of defence, the transaction table has a unique index on (user, key), so even if that layer failed the database cannot record two transactions for one key. If the server dies at any point, a retry either finds the finished transaction and rebuilds the same answer, or finds nothing and runs once."
