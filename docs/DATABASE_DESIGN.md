# Database design

Status after Phase 9: ten collections exist (`beneficiaries` and `notifications` added in Phase 9; Phase 8 only changed indexes). Before that, eight existed (`users`, `sessions`, `loginhistories`, `accounts`, `transactions`, `ledgerentries`, `reconciliationruns`, `idempotencykeys`). Accounts, transactions, ledger entries, idempotency keys, beneficiaries, notifications and audit logs are added in later phases and documented here when they are built.

## Rules that apply to every collection
- **Money is integer paise** (`utils/money.js`). No collection stores a float amount.
- **Uniqueness is enforced by unique indexes, not by "check then insert" code.** Two requests can both pass an application-level check at the same instant. Only the database can say no to the second one atomically.
- **Secrets are hashed**: passwords (bcrypt), refresh tokens (SHA-256 of the token).

## users (`models/User.js`)
| Field | Notes |
|---|---|
| `name`, `phone` | Profile data. Phone is optional. |
| `email` | Lowercased and trimmed. **Unique index.** |
| `passwordHash` | bcrypt. `select:false`, so queries never return it unless they ask with `+passwordHash`. |
| `role` | `USER` or `ADMIN`. Default `USER`. Never settable through the public API. |
| `failedLoginAttempts`, `lockUntil` | Lockout state. |
| `passwordChangedAt` | Audit information. |
| `createdAt`, `updatedAt` | Mongoose timestamps. |

Indexes: `email` unique. `toPublic()` is the only shape of a user that leaves the server.

## sessions (`models/Session.js`)
One document per logged-in browser/device.
| Field | Notes |
|---|---|
| `user` | Owner. |
| `refreshTokenHash` | SHA-256 of the **current** refresh token. Replaced on every rotation. |
| `userAgent`, `ip`, `lastUsedAt` | Shown to the user in "Active sessions". |
| `expiresAt` | Absolute expiry (refresh-token lifetime). |
| `revokedAt`, `revokedReason` | `LOGOUT`, `USER_REVOKED`, `PASSWORD_CHANGED`, `TOKEN_REUSE`. A revoked row is kept, not deleted, as evidence. |

Indexes: `{user, revokedAt, expiresAt}` for "list my active sessions"; TTL index on `expiresAt` that deletes rows 30 days after they expire.

## loginhistories (`models/LoginHistory.js`)
Append-only log of every login attempt: `user` (null when the email is unknown), `email`, `success`, `reason`, `ip`, `userAgent`, `createdAt`. Indexes: `{user, createdAt:-1}`; TTL deletes rows after one year.

## accounts (`models/Account.js`)
| Field | Notes |
|---|---|
| `user` | Owner. Set from the session, never from input. |
| `accountNumber` | 12 digits: 11 random + a Luhn check digit. **Unique index.** Immutable. |
| `type` | `SAVINGS` or `CURRENT`. Immutable. |
| `nickname`, `currency` | Display name; currency is stored explicitly (`INR`) and immutable. |
| `balance` | **Integer paise**, never negative. Changed only by the transfer engine (Phase 4+). No API field maps to it. |
| `openingBalance` | The balance at creation. Immutable. Defines reconciliation: `balance = openingBalance + credits - debits`. |
| `minimumBalance` | Floor a debit must leave (Savings Rs 100, Current Rs 0). Copied at creation so later policy changes do not rewrite history. |
| `status`, `frozenBy`, `statusChangedAt`, `closedAt` | `ACTIVE`/`FROZEN`/`CLOSED`. `frozenBy` (`USER`/`ADMIN`) decides who may unfreeze. |
| `ledgerSeq` | Number of ledger entries posted for the account. Incremented by the same atomic update as the balance, so entry sequence numbers are gap-free. |
| `statusHistory` | Embedded audit trail of every status change (from, to, role, reason, time). |

Indexes: `accountNumber` unique; `{user, status, createdAt:-1}` for "my accounts".

**Three layers protect the balance**
1. Schema: `min: 0` and an integer validator (catches mistakes made through Mongoose).
2. Collection validator (`config/dbValidators.js`): MongoDB rejects any write that makes `balance` negative or fractional, even a raw `updateOne` that bypasses Mongoose. Tested.
3. From Phase 4, the debit's own filter (`balance >= amount + minimumBalance`, `status: ACTIVE`).

**Opening balance (demo only).** New accounts start with `OPENING_BALANCE_PAISE` (default 0; `.env.example` sets Rs 10,000 so the demo has money to move). There is no deposit feature, so this value is the only source of money in the system. It must be 0 in any real deployment.

## transactions (`models/Transaction.js`)
One document per money-movement **attempt** (successful or not).
| Field | Notes |
|---|---|
| `reference` | `TXN-` + 16 hex. **Unique index.** Immutable. |
| `type`, `purpose` | `TRANSFER` (`REVERSAL` in Phase 7); `STANDARD` or `CLOSE_SWEEP`. |
| `fromAccount`, `toAccount`, `fromUser`, `toUser`, `fromAccountNumber`, `toAccountNumber` | Copied at creation so history and ownership queries need no joins. All immutable. |
| `amount` | Integer paise, >= 1. Immutable. |
| `status` | `PENDING`, `COMPLETED`, `FAILED`, `REVERSED`; moves only along `TRANSACTION_TRANSITIONS`. |
| `failureCode`, `failureReason`, `completedAt`, `failedAt`, `statusHistory` | Outcome and audit trail. |

Phase 7 fields: `initiatedBy`, `idempotencyKey`; for reversals `reversalOf`, `reversalOfReference`, `reason`; on a reversed original `reversedByReference`, `reversedAt`. `type` is now `TRANSFER` or `REVERSAL`.
Phase 8 history indexes: `{fromUser, createdAt:-1, _id:-1}`, `{toUser, ...}`, `{fromAccount, ...}`, `{toAccount, ...}` (replacing the earlier two-field versions; run `npm run sync-indexes` on an existing database). On `ledgerentries`: `{account, createdAt, seq}` for statements. Why `_id` is last: `PERFORMANCE_OPTIMIZATION.md`.
Extra indexes: **unique partial `{initiatedBy, idempotencyKey}`** (the database refuses a second transaction for one user and key) and **unique partial `{reversalOf}` where status is COMPLETED** (one completed reversal per original).
Indexes: `reference` unique; `{fromUser, createdAt:-1}` and `{toUser, createdAt:-1}` (history, Phase 8); `{status, createdAt}` (recovery sweeper and admin "failed transactions").
Immutable fields use Mongoose `immutable: true`. Ledger entries (Phase 6) will be a separate append-only collection referencing `reference`.

## ledgerentries (`models/LedgerEntry.js`)
Append-only: one DEBIT and one CREDIT per completed transaction. Fields: `transaction`, `reference`, `account`, `accountNumber`, `user`, `entryType`, `amount` (integer paise >= 1), `seq`, `balanceAfter`, `counterpartyAccountNumber`, `description`, `createdAt`; all immutable.
Indexes: **unique `{account, seq}`**, **unique `{transaction, entryType}`**, `{user, createdAt:-1}`. A collection validator rejects malformed entries even from raw writes. Full explanation: `DOUBLE_ENTRY_LEDGER.md`.

## beneficiaries (`models/Beneficiary.js`) and notifications (`models/Notification.js`) (Phase 9)
`beneficiaries`: `user`, `accountNumber` (both immutable), `nickname`. Indexes: **unique `{user, accountNumber}`** (no duplicate recipient, enforced by the database), `{user, createdAt:-1}`.
`notifications`: `user`, `kind`, `title`, `message`, `data`, `read`, `readAt`, `dedupeKey`, `expiresAt`, `createdAt`. Indexes: **unique `{dedupeKey}`** (an event is announced once), `{user, _id:-1}` (newest first), `{user, read, _id:-1}` (unread list and counter), **TTL on `expiresAt`** (90 days).
`transactions` gained `notifyPending` and `notifiedAt` (the outbox flag, set in the same atomic update that completes or fails the transaction) and a partial index `{notifyPending, updatedAt}` where `notifyPending` is true.

## idempotencykeys (`models/IdempotencyKey.js`)
One document per `(user, key)`: `operation`, `requestHash` (SHA-256 of the normalised request), `status` (`PROCESSING`/`COMPLETED`/`UNCERTAIN`), `lockedAt`, stored `responseStatus` and `responseBody`, `expiresAt`. Indexes: **unique `{user, key}`** (the lock), **TTL on `expiresAt`** (records vanish 24 h after creation), `{status, lockedAt}` (recovery). See `IDEMPOTENCY.md`.

## reconciliationruns (`models/ReconciliationRun.js`)
Insert-only results of reconciliation: `startedAt`, `finishedAt`, `triggeredBy`, `deep`, `status` (CLEAN or DISCREPANCIES), counts, `totals`, and up to 200 `discrepancies` (`type`, account number or transaction reference, `expected`, `actual`, `difference`, `detail`). Index `{createdAt:-1}`.

## Why sessions are a collection and not "just JWTs"
A pure JWT cannot be revoked before it expires. The requirements need logout, "revoke that device" and "sign out other devices after a password change" to work **immediately**, so the server keeps session state and checks it on every authenticated request (one indexed lookup).

## Mongoose vs. raw driver
Mongoose gives schemas, defaults and validation. Anything that must be atomic (counters, token rotation, later the balance debit) uses a single conditional update such as `findOneAndUpdate(filter, update)` so the check and the write happen as one database operation.
