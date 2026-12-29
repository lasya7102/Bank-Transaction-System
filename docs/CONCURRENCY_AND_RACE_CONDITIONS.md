# Concurrency and race conditions (Phases 4-5)

This is the document to read before an interview. Everything here describes code that exists and numbers that were measured in this project's test environment (a single-node MongoDB 8.3 replica set in a sandbox). They show behaviour, not capacity: they are not a claim about how many users the system supports.

## 1. The problem, in Ledger Bank terms
Account A holds Rs 10,000. Two requests arrive at the same instant: send Rs 8,000, send Rs 7,000. Only one may succeed. A **race condition** is any bug whose outcome depends on the timing of concurrent requests. Two classic ones:

- **Check-then-act (double spending):** both requests read "Rs 10,000, enough", then both debit. A ends at -Rs 5,000.
- **Lost update (read-modify-write):** both read the balance, add their amount in application code, and write it back. The second write overwrites the first.

`npm run demo:concurrency` reproduces both with 100 simultaneous requests (scratch database, dropped afterwards). Real output (three runs gave the same shape):

| Approach | Expected | Actual |
|---|---|---|
| Naive read-modify-write (100 credits of Rs 10) | Rs 1,000 received | **Rs 10 to Rs 20 received** (99 updates lost) |
| Naive check-then-debit (100 x Rs 200 from Rs 10,000) | 50 succeed, balance Rs 0 | **100 succeed, balance -Rs 10,000** |
| One atomic conditional update on one document | 50 succeed, balance Rs 0 | 50 succeed, balance Rs 0 |
| Ledger Bank engine, queue on | 50 succeed, 50 refused | 50 succeed, 50 refused, 0 DB retries, about 1.1-1.3 s |
| Ledger Bank engine, queue off (database only) | never more than 50, money consistent | 9-16 succeed, rest "busy", about 480 DB retries, money consistent |

## 2. Concepts, tied to the code
- **Atomic operation.** A single-document update in MongoDB is atomic: the filter and the change happen as one step. `findOneAndUpdate({ _id, status:'ACTIVE', $expr: balance >= minimumBalance + amount }, { $inc: { balance: -amount } })` (`debit()` in `transfer.service.js`) therefore checks the funds *at the moment of the change*. There is no gap in which another request can slip in.
- **ACID.** *Atomicity*: debit, credit and `PENDING -> COMPLETED` commit together or not at all. *Consistency*: balances never negative (conditional update, schema, and a MongoDB collection validator), total money unchanged, status moves only along the state machine. *Isolation*: concurrent transactions do not see each other's uncommitted work (snapshot isolation, below). *Durability*: `writeConcern: majority`, so a committed transfer survives a primary failover.
- **MongoDB session and transaction.** `runTransaction` starts a session, `startTransaction({ readConcern: snapshot, writeConcern: majority })`, runs the work, commits, and always ends the session. Every database call inside the work receives `{ session }`. A call that forgets it would run **outside** the transaction and would not be rolled back, which is why the service passes the session explicitly everywhere.
- **Optimistic concurrency.** Assume conflicts are rare; do the work; if the database detects a conflict, abort and retry. MongoDB transactions work this way: the second transaction to write a document another uncommitted/newer transaction touched gets a `WriteConflict` (label `TransientTransactionError`) and is aborted. `runTransaction` retries only that label, at most `TXN_MAX_ATTEMPTS` (6) times, with exponential backoff and **full jitter** (so conflicting transactions do not retry in lockstep).
- **Pessimistic concurrency.** Assume conflicts are likely; make requests wait in line so they cannot conflict. `utils/keyedMutex.js` is a per-account FIFO queue held while the transaction runs.
- **Lost update prevention.** Credits are `$inc`, never "read, add, `$set`". The increment is applied by the database to the current value.
- **Deadlock avoidance.** Two layers: queue keys are always taken in sorted order, and the two balance updates are always applied in account-id order, so A->B and B->A transfers cannot wait on or abort each other in a cycle.

## 3. The layered strategy (what protects what)
| Layer | Mechanism | Job | If removed |
|---|---|---|---|
| 1 | Input validation, ownership in the query | Reject bad requests before any write | Bad data reaches the engine |
| 2 | Per-account FIFO queue (`keyedMutex.js`) | **Performance.** One transfer per account at a time, so almost no conflicts | Still correct, but slow and "busy" under contention (table above) |
| 3 | Conditional atomic debit/credit | **Correctness.** Funds, status and ownership checked at the moment of change | Overspending (demo row 2) |
| 4 | Snapshot transaction + write-conflict retry | **Atomicity** of debit + credit + status; backstop against races across processes | Partial transfers |
| 5 | Database constraints: collection validator (balance whole and >= 0), unique indexes (`accountNumber`, `reference`), immutable fields | Last line of defence against bugs | A bug could write a bad balance |

Design rule: **layer 2 is an optimization, layers 3-5 are the guarantees.** Tests prove it by turning layer 2 off and checking that money is still never overspent or lost.

## 4. What happens inside when 100 requests arrive at once
1. 100 HTTP requests are accepted. Each is validated and authenticated; the sender's account and the recipient are loaded (parallel, read-only).
2. Each inserts a `PENDING` Transaction row (money has not moved).
3. Each asks the queue for the two account ids. The first gets both locks; 99 wait in FIFO order (measured peak queue depth: 99).
4. The lock holder opens a database transaction: conditional debit -> credit -> mark `COMPLETED` -> commit -> release locks. The next in line starts. No two transactions touch these accounts at the same time, so there are **0 write conflicts**.
5. After 50 debits the balance is Rs 0. The 51st debit's filter no longer matches; the service reads the account, sees it is simply short of funds, aborts the (empty) transaction, and records the row `FAILED (INSUFFICIENT_FUNDS)`. The client gets 422.
6. End state, verified from the database in the test: 50 `COMPLETED`, 50 `FAILED`, 0 `PENDING`, sender Rs 0, receiver +Rs 10,000, every balance equal to its starting balance plus completed money in minus completed money out.

## 5. Results (this environment)
Same test, 100 simultaneous Rs 200 transfers out of a Rs 10,000 account:

| Configuration | Succeeded | Busy (503) | DB retries | Time |
|---|---|---|---|---|
| Phase 4 (no queue, 6 attempts) | 8 (3 of 3 runs) | 92 | not measured | not measured |
| Phase 5, queue on | **50 (exactly)** | 0 | 0 | 1.3-1.7 s through HTTP, 1.1-1.3 s in the demo |
| Queue off, 6 attempts | 11 | 89 | 483 | 2.2 s |
| Queue off, 12 attempts | 47 | 53 | 969 | 3.1 s |
| Queue off, 20 attempts | 50 | 0 | 1,324 | 3.7 s |

Reading it: without the queue, correctness holds in every row, but success depends on how many retries you allow, and each retry is wasted database work (about 14 attempts per request at 20). Raising the retry limit is the wrong fix, since retries must stay bounded; queueing is the right one. The default stays at 6.

## 6. Limits of MongoDB transaction isolation, and of this design
- **Snapshot isolation, not serializable.** A transaction reads a consistent snapshot and conflicts are detected only when two transactions **write the same document**. It does not prevent *write skew*: two transactions each read documents X and Y, then each write a different document based on what they read, and both commit. Ledger Bank avoids the pattern: each business rule is enforced on **one document** by a conditional update on that document (balance and status live on the account), and conservation of money is guaranteed by writing both accounts in the same transaction.
- **Reads inside the transaction are a snapshot.** That is why the "why did it fail" lookup after a failed conditional update is only used to choose an error message, never to decide whether to move money.
- **Transactions are bounded.** MongoDB aborts transactions that run too long (default 60 s) and large ones hurt performance. Ours touch 3 documents and last milliseconds.
- **Retry safety.** The transaction body can run more than once, so it touches the database only through the session and has no other side effects (notifications and ledger entries are written inside the transaction or after commit, never half-way).
- **Commit uncertainty.** If the commit result is lost, retrying the commit is safe (it is idempotent); if still unknown the status row is read to learn the truth (`resolveUnknownOutcome`).
- **The queue is per process.** With several server processes, each has its own queue; requests on different processes can still conflict, and then layers 3-5 plus bounded retries keep the money correct (the "queue off" rows above are exactly that case). A shared lock (for example a database lease document or Redis) would restore queueing across servers; it was deliberately **not** added, to keep the project simple and free of extra infrastructure.
- **Hot accounts are serial by nature.** One account's transfers execute one after another. Different accounts run in parallel. That is the correct behaviour for a balance, but a very hot account is a throughput ceiling.
- **Bounded waiting.** A queue holds at most `LOCK_MAX_QUEUE` (500) waiters per account and a waiter gives up after `LOCK_WAIT_TIMEOUT_MS` (15 s). Both return 503 `BUSY` (with `Retry-After: 1`), record the attempt as `FAILED(BUSY)`, and move no money. This is backpressure: memory stays bounded and clients are told to slow down.
- **Single-node test database.** Tests use a one-node replica set. They exercise transactions, conflicts and write concerns, but not real network partitions or failover.

## 7. Files
`services/transfer.service.js` (debit, credit, ordering, queue usage), `utils/keyedMutex.js`, `utils/runTransaction.js`, `utils/metrics.js`, `config/concurrency.js`, `config/dbValidators.js`, `scripts/concurrencyDemo.js`, `tests/keyedMutex.test.js`, `tests/concurrency.test.js`, `tests/transfer.test.js`.

Configuration (`.env`): `TRANSFER_LOCKING` (on/off), `LOCK_MAX_QUEUE`, `LOCK_WAIT_TIMEOUT_MS`, `TXN_MAX_ATTEMPTS`.

## 8. How to test and demonstrate
- `npm test` (123 tests). Concurrency ones: "TEST 4" (queue on and off), lost-update test, both-directions test, random storms (240 transfers between 6 accounts, queue on and off), backpressure, wait timeout, lock-leak checks. Every storm ends with `expectConsistent`: no negative balance, total money unchanged, nothing `PENDING`, every balance equal to starting balance plus completed transactions, every `FAILED` row has a reason.
- `npm run demo:concurrency` for the live comparison (section 1).
- Break it on purpose: set `lockingEnabled` off, or remove the balance condition from `debit()`, and watch which tests fail (this was done: disabling the queue failed 6 tests, a queue that never waits failed 9, removing the balance condition failed 4).

## 9. Interview answers in one breath
"Correctness comes from the database, not from my application locks: a conditional atomic update checks funds at the moment it debits, debit and credit sit in one snapshot transaction, and the database itself rejects a negative balance. On top of that I put a small bounded per-account queue purely for performance, because MongoDB aborts conflicting transactions instead of queueing them. I tested it by turning the queue off and by writing the naive versions: the naive ones lose money, the engine never does."
