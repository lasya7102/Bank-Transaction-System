# Double-entry ledger and reconciliation (Phase 6)

## What it is
Every completed transfer writes **two ledger entries**: a `DEBIT` on the sender's account and a `CREDIT` on the receiver's, for the same amount, in the **same database transaction** as the balance changes. Entries are **append-only**. A reconciliation process compares what each account *says* it holds with what its ledger *proves* it should hold.

## Why this design
- **Money has two sides.** If every posting must have an equal debit and credit, then across the whole ledger *total credits = total debits*, always. That single equation is a free, constant self-check on the entire system.
- **The balance field is a cache; the ledger is the record.** `accounts.balance` is fast to read and is what debits check against. The ledger explains *why* it has that value. When the two disagree, something is wrong and we want to know immediately.
- **Why ledger entries must be immutable.** (1) Audit: a record that can be edited proves nothing, so an auditor, a customer in a dispute or a regulator can only rely on history that nobody could have changed. (2) Reconciliation: it compares two records; if the second can be rewritten to match the first, mismatches vanish and the check becomes meaningless. (3) Corrections stay visible: a mistake is fixed by posting *new* entries (Phase 7 reversal) that cancel the old ones, so "what was believed, and when it was corrected" is itself recorded. (4) Debugging and security: an attacker or a bug that rewrites history leaves nothing to detect if history is mutable.

## Files
| Concern | File |
|---|---|
| Ledger entry model, immutability hooks, unique indexes | `models/LedgerEntry.js` |
| Posting inside the transfer transaction | `services/transfer.service.js` (`postLedgerEntries`, `debit`, `credit`) |
| Ledger queries | `services/ledger.service.js`, `controllers/ledger.controller.js` |
| Reconciliation | `services/reconciliation.service.js`, `models/ReconciliationRun.js`, `scripts/reconcile.js` |
| Database validators | `config/dbValidators.js` |
| Tests | `tests/ledger.test.js` (and the shared consistency check in `tests/concurrency.test.js`) |

## Data model
`ledgerentries`: `transaction`, `reference`, `account`, `accountNumber`, `user`, `entryType` (DEBIT/CREDIT), `amount` (integer paise > 0), `currency`, `seq`, `balanceAfter`, `counterpartyAccountNumber`, `description`, `createdAt`. Every field is `immutable` in the schema.

- **`seq`**: the account's n-th entry. `accounts.ledgerSeq` is incremented by the *same atomic update* that changes the balance (`$inc: { balance, ledgerSeq: 1 }`), and the updated document comes back with both values, so the entry gets exactly the right `seq` and `balanceAfter` with no extra read and no race. Sequence numbers are therefore gap-free, and a gap means an entry is missing.
- **`balanceAfter`**: the balance right after this entry. It makes every entry self-describing (statements, Phase 8) and lets reconciliation replay history.
- **Indexes that act as constraints:** unique `{account, seq}` (no duplicated or re-used sequence number) and unique `{transaction, entryType}` (at most one DEBIT and one CREDIT per transaction). Plus a MongoDB collection validator: `entryType` in {DEBIT, CREDIT}, `amount`, `seq`, `balanceAfter` whole numbers in range, even for raw inserts.

## Posting flow (inside `runTransaction`)
1. Conditional debit (`balance`, `ledgerSeq` updated) and credit, in id order.
2. `LedgerEntry.create([debit, credit], { session })`, using the post-update documents.
3. `PENDING -> COMPLETED`.
4. Commit. All of it, or none of it.

Tested: a crash after the entries are written but before completion leaves **no** entries, no balance change and `ledgerSeq` untouched; a failure while writing the entries rolls the balances back; failed and refused transfers write nothing.

## The opening-balance approach
An account is created holding `openingBalance` (immutable). This is the **only** money in the system with no ledger entry, and it is stored explicitly. The reconciliation identity is:

`expected balance = openingBalance + sum(CREDIT) - sum(DEBIT)`

(Alternative designs post an "opening deposit" entry from a bank-owned system account. That is cleaner accounting but needs a bank account and a deposit feature, which are outside this project's scope.) **Development databases created before Phase 6 have transfers without entries; reconciliation will correctly flag them. Reset the dev database.**

## Reconciliation (`runReconciliation`)
**Read-only.** It never edits a balance or an entry. It records what it finds in `reconciliationruns` (insert-only).

Per account (each in a **snapshot transaction**, so the account and its ledger are read at the same instant; without that, a transfer committing between the two reads would raise a false alarm; tested with 7 runs during an 80-transfer storm):
| Finding | Meaning |
|---|---|
| `BALANCE_MISMATCH` | stored balance differs from opening + credits - debits (reports expected, actual, difference) |
| `SEQUENCE_GAP` | `ledgerSeq` does not match the entries present, i.e. entries missing or extra |
| `RUNNING_BALANCE_MISMATCH` | the last entry's `balanceAfter` differs from the stored balance |
| `ENTRY_MISMATCH` | (`deep` mode) replaying the entries one by one, the running balance breaks at this entry |

Across the whole ledger (one snapshot):
| Finding | Meaning |
|---|---|
| `TXN_UNBALANCED` | a transaction does not have exactly one DEBIT and one CREDIT of equal amount |
| `TXN_MISSING_ENTRIES` | a COMPLETED/REVERSED transaction lacks its pair, or an entry's amount differs from the transaction's |
| `ORPHAN_ENTRIES` | entries for a transaction that does not exist or is not completed |
| `LEDGER_NOT_ZERO_SUM` | total credits differ from total debits |
| `MONEY_NOT_CONSERVED` | the sum of balances differs from the sum of opening balances plus net ledger |

How to run: `npm run reconcile` (add `-- --deep`; prints a summary and exits **1** on any discrepancy, so cron or CI can alert), or the admin API (below). A run reports the affected **account number** or **transaction reference**, the expected and actual values, and is stored with who triggered it.

Real output after one ledger amount was edited directly in the database (`200050 -> 1`):
```
Reconciliation DISCREPANCIES: 2 accounts, 6 ledger entries, 3 completed transactions, 6 discrepancies
 - BALANCE_MISMATCH 491972799523: expected 987424, actual 787375 (opening 1000000 + credits 0 - debits 12576)
 - ENTRY_MISMATCH 491972799523: expected 999999, actual 799950 (entry seq 1 ...: running balance does not match)
 - TXN_UNBALANCED TXN-E879938037416EEA: expected debit == credit, actual 1 debit(s) of 1, 1 credit(s) of 200050
 - TXN_MISSING_ENTRIES TXN-E879938037416EEA: ...
 - LEDGER_NOT_ZERO_SUM : expected credits == debits, actual credits 212625, debits 12576
 - MONEY_NOT_CONSERVED : ...
exit code: 1
```

## Protecting the ledger: what is enforced, and what is not
| Layer | What it does | Strength |
|---|---|---|
| Schema `immutable` fields | Mongoose ignores changes to every field | Weak alone |
| Model hooks (`LedgerEntry.js`) | `save()` on an existing entry, `updateOne/Many`, `replaceOne`, `findOneAnd*`, `deleteOne/Many`, `document.deleteOne/updateOne`, and `bulkWrite` containing anything but inserts all throw `LEDGER_IMMUTABLE`. Tested for 14 call paths | Stops any code that uses the models |
| No routes | The API offers read-only ledger access. Tested | Removes the remote attack surface |
| Unique indexes + validator | Duplicates and malformed rows are refused by MongoDB itself | Database-enforced |
| Reconciliation | **Detects** any change made behind the application's back (edits, deletions, injections, edited balances) and reports it. Tested with raw-driver tampering | Detective, not preventive |
| **Not implemented: database roles** | The real preventive control is a MongoDB user for the application with `insert` and `find` only on `ledgerentries`, so even a compromised application cannot rewrite history. Recommended for production; it needs deployment-level setup | |
| **Not implemented: hash chain** | Each entry could store a hash of its content plus the previous entry's hash, making edits detectable without recomputing balances. The gap-free `seq` plus reconciliation already catches edits and deletions here, so it was left out to keep the design simple | |

The honest statement: **application code cannot modify the ledger, and anything done directly in the database is detected by the next reconciliation, but it is not physically prevented** until database permissions are tightened.

## Limits
- Opening balances have no ledger entries (see above).
- Reconciliation reads everything. The global checks run in one snapshot transaction, which MongoDB limits to 60 seconds by default; for very large ledgers run it per account (`accountIds`) or off-peak. The per-account checks are batched 10 at a time.
- A run stores at most 200 discrepancies (the count is always exact; `truncated` says so).
- It proves the books are *internally consistent*. It cannot tell whether a transfer was *authorized* by the right person; that is authentication and ownership (Phase 2-4).
- **Reversals (Phase 7) post new compensating entries; the original entries stay untouched.** A reversal is a new `REVERSAL` transaction whose DEBIT hits the original receiver and CREDIT the original sender, with the next `seq` on each account. Tested: the original entries are byte-for-byte identical afterwards, the ledger gains exactly two entries, and deep reconciliation is clean. Rules and failure cases: `FAILURE_HANDLING.md`.
- The admin run is recorded with the triggering user id, but there is no general admin audit log until Phase 10.

## How to test
`npm test`: 21 tests in `ledger.test.js` (posting, rollback, database guarantees, immutability on 14 paths, clean reconciliation, 5 kinds of tampering, reconciliation during a storm, ledger API, admin API). Every storm in `concurrency.test.js` now also asserts 2 entries per completed transaction and a CLEAN deep reconciliation. Manually: run transfers, `npm run reconcile`, then edit an entry in `mongosh` and run it again.

Deliberate breakages, all caught by tests: ledger never posted (17 fail), debit side only (15 fail), immutability hooks removed (1 fails), reconciliation ignoring balances (5 fail), entries written outside the transaction (2 fail), sequence not incremented atomically (13 fail).

## Interview answers in one breath
"Every transfer posts a debit and a credit inside the same transaction as the balance update, so they commit or roll back together. Entries are append-only and carry a gap-free sequence number that the balance update itself increments, so a missing entry is detectable. Reconciliation recomputes each balance from opening balance plus ledger and compares it to the stored balance at a consistent snapshot; it reports differences and never repairs them. The application can't edit history, and anything done directly in the database is caught by the next reconciliation; for prevention you'd also restrict database permissions."
