# Money transfer flow (Phase 4)

Status: transfers, close-and-sweep, recipient lookup, transaction records and bounded retries are built and tested. **Added later:** idempotency, reversals and the recovery sweeper (Phase 7, see `IDEMPOTENCY.md`, `FAILURE_HANDLING.md`). **Not built yet:** history and statements (Phase 8), notifications (Phase 9). Heavy-contention tuning was done in Phase 5.

## What it does and why
It moves money from one account to another so that **either both balances change or neither does**, and so a request that fails leaves a clear record of why. This is the core guarantee of the project: money is never debited without being credited, never lost, never created.

## Files
| Concern | File |
|---|---|
| Orchestration, debit/credit, sweep | `services/transfer.service.js` |
| Transaction runner with bounded retry | `utils/runTransaction.js` |
| Transaction record | `models/Transaction.js` |
| State machine | `utils/transactionState.js`, `constants/index.js` (`TRANSACTION_TRANSITIONS`) |
| HTTP | `routes/transfer.routes.js`, `controllers/transfer.controller.js`, `validators/transfer.validator.js` |
| Money parsing | `utils/money.js` |
| Tests | `tests/transfer.test.js`, `tests/transactionState.test.js` |

## APIs
- `POST /api/transfers` body `{ fromAccountId, toAccountNumber, amount: "2000.50", description? }`. `amount` is a **string** of rupees, never a JSON number.
- `GET /api/transfers/recipients/:accountNumber` returns a masked holder name ("Asha R.") so the sender can confirm who they are paying.
- `POST /api/accounts/:id/close-and-sweep` body `{ destinationAccountId }` moves the whole balance to another of your own accounts and closes the source.

## The flow, step by step (`transfer()`)
0. **(Phase 7) Claim the Idempotency-Key.** The HTTP layer requires the header, claims the key with a unique-index insert, and either runs the steps below once, replays the stored answer, or waits for the request that owns the key.
1. **Validate before touching anything.** Amount parsed to integer paise (`rupeesToPaise`), must be > 0 and <= Rs 1,00,000. Recipient number must pass the check digit. The sender's account is loaded **with `user: senderId` in the query**, so another user's id is a 404. Self-transfer is refused. The recipient is looked up by number.
   Nothing is written if any of this fails.
2. **Insert a `Transaction` with status `PENDING`.** Money has not moved. This durable row means that if the server dies now, there is evidence of an attempt.
3. **Open one MongoDB transaction** (`runTransaction`) and inside it, in a fixed order:
   - **Debit**, one atomic conditional update:
     `findOneAndUpdate({ _id, user, status: 'ACTIVE', $expr: balance >= minimumBalance + amount }, { $inc: { balance: -amount } })`
   - **Credit**, one atomic conditional update: `{ _id, status in [ACTIVE, FROZEN] }`, `$inc: balance +amount`.
   - **Post the two ledger entries** (DEBIT and CREDIT, equal amounts) using the post-update account documents for `seq` and `balanceAfter` (Phase 6).
   - **Mark the Transaction `COMPLETED`**, conditional on it still being `PENDING`.
4. **Commit.** All three changes become visible together, or none do. `COMPLETED` is written *inside* the money transaction, so it can never be visible before the money has committed.
5. **On any failure** the database transaction is aborted (everything rolls back), then, outside it, the row is moved `PENDING -> FAILED` with a failure code and reason.
6. Return the reference (`TXN-` + 16 hex) and the sender's new balance.

## Why the debit is a conditional update and not "read, check, write"
A read-check-write has a gap: two requests can both read Rs 10,000, both decide that they can afford their transfer, and both debit. The conditional update has no gap, because MongoDB evaluates the condition and applies the change as **one atomic operation on the document**. The second request's condition is evaluated against the balance the first one left behind.

We learned something while testing this, and it matters for interviews:
- **Inside a snapshot-isolation transaction, MongoDB also detects write-write conflicts**, and aborts the later transaction (`TransientTransactionError`). That is a second line of defence. When I put the balance *check inside* the retried transaction function, the retry simply re-ran the check on fresh data and the race could not be triggered.
- A **real** read-check-write bug checks *before* the transaction (as controllers often do) and then decrements unconditionally inside it. We built exactly that as a deliberate breakage. The concurrency test caught it (both with and without the database validator as a backstop).
- So the safe rule is: **the condition must be in the same update that changes the balance**, whatever isolation level is configured. The conflict detection is a backstop, not the design.

## Failure handling
| What goes wrong | What happens | Money |
|---|---|---|
| Invalid amount/number, self-transfer, unknown recipient, not your account | 4xx before anything is written | untouched, no record |
| Insufficient funds / below minimum | 422 `INSUFFICIENT_FUNDS`, row `FAILED` | untouched |
| Sender frozen or closed | 409 `ACCOUNT_FROZEN` / `ACCOUNT_CLOSED`, row `FAILED` | untouched |
| Recipient closed (a frozen one can receive) | 409 `RECIPIENT_UNAVAILABLE`, row `FAILED` | untouched |
| Write conflict with another transaction | `TransientTransactionError`: the database aborted it, we rerun the whole transaction, at most 6 attempts, with jittered backoff | untouched until a commit |
| Still conflicting after 6 attempts | 503 `CONTENTION`, row `FAILED` | untouched |
| Queue full or waited too long for the account (Phase 5) | 503 `BUSY` with `Retry-After`, row `FAILED(BUSY)` | untouched |
| Programming error or crash mid-transaction | transaction aborted, 500 with a generic message, row `FAILED` (`INTERNAL_ERROR`) | untouched |
| Commit result unknown (answer lost) | commit is retried (3 times, idempotent), then **we read the row**: `COMPLETED` means success, `FAILED` means failure, `PENDING` means 503 `TRANSFER_STATUS_UNKNOWN`. We never guess and never mark `FAILED` while unsure | exactly one outcome |
| Process dies before the transaction | row stays `PENDING` with no money moved; the recovery sweeper marks it `FAILED / ABANDONED` after `PENDING_STALE_MS` (Phase 7) | untouched |
| Permanent errors (validation, funds) | **never retried** | n/a |

A `PENDING` row can never have moved money, because the only code that moves money also flips it to `COMPLETED` in the same atomic commit. That is what makes crash recovery simple. It also means a late sweeper and a slow transfer cannot both win: the transfer's `PENDING -> COMPLETED` update fails if the sweeper already changed the row, and that aborts the whole money transaction. (Tested: "a transaction that is no longer PENDING cannot be completed".)

## Fixed update order
MongoDB does not queue conflicting transactions; it aborts one. If A->B and B->A each wrote their own account first, they would abort each other repeatedly. Both transfers therefore write the **lower account id first**; the loser conflicts on its first write and retries while the winner proceeds.

## Close and sweep
A Savings account must keep Rs 100, so an ordinary transfer can never empty it, but closing requires a zero balance. `closeAndSweep` is the one allowed exception: it moves the **entire** balance to another of the user's own active accounts and closes the source in the same atomic update, waiving the minimum. The debit condition is `balance == the amount shown to the user` (compare-and-swap), so if a payment arrives in between, it answers `BALANCE_CHANGED` instead of moving an amount the user never saw. It is recorded as a transaction with `purpose: CLOSE_SWEEP`.

## Interactions with Phase 3 rules (tested)
- Frozen accounts cannot send but can receive. Closed accounts can do neither.
- **Close racing with an incoming credit** never leaves a CLOSED account holding money: the close needs `balance == 0` and the credit needs `status != CLOSED`; both are atomic on the same document, so the database orders them. 8 randomised rounds assert the invariant.

## Contention (resolved in Phase 5)
In Phase 4, 100 simultaneous Rs 200 transfers out of one Rs 10,000 account gave **8 successes and 92 `503 CONTENTION`**: correct but not live, because every transfer writes the same document and MongoDB aborts all but one. Phase 5 adds a bounded per-account FIFO queue (`utils/keyedMutex.js`) around the transaction: the same test now gives **exactly 50 successes and 50 `INSUFFICIENT_FUNDS`, with 0 retries**. The queue is a performance layer only; the guarantees still come from the conditional update and the transaction. Details and numbers: `CONCURRENCY_AND_RACE_CONDITIONS.md`.

## Protections and remaining gaps
- **Idempotency (Phase 7).** A client that times out can safely resend with the same `Idempotency-Key`; the transfer happens once. The UI's "Check status" button does exactly this.
- Failed attempts are recorded; abuse is limited by a per-user rate limit (30/min) which has not been load-tested.

## How to test
`npm test` (39 new tests). Key ones: "simultaneous 8,000 and 7,000", "crash BETWEEN the two balance updates", "transient write conflict is retried and applied EXACTLY once", "retries are BOUNDED", "UNKNOWN commit result". Manual: use the Transfer page, then check both balances on the Accounts page.
