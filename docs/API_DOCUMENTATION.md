# API documentation

Base path `/api`. Responses are `{ "success": true, "data": ... }` or
`{ "success": false, "error": { "code", "message", "details?", "requestId" } }`.
Authentication is by HTTP-only cookies set at login; send requests with credentials. Money is always **integer paise**.
Common errors: 400 `VALIDATION_ERROR` (unknown or invalid fields), 401 `UNAUTHORIZED`, 403 `FORBIDDEN`, 404 `NOT_FOUND`, 409 conflicts, 429 `RATE_LIMITED`.

This file grows each phase. Endpoints below exist and are tested.

## Health
| Method | Path | Notes |
|---|---|---|
| GET | `/health` | Liveness |
| GET | `/health/ready` | Runs a real DB transaction; 503 if it fails |

## Authentication (Phase 2)
| Method | Path | Body | Notes |
|---|---|---|---|
| POST | `/auth/register` | `name, email, password, phone?` | 201, sets cookies. 409 `EMAIL_TAKEN` |
| POST | `/auth/login` | `email, password` | 401 `INVALID_CREDENTIALS`, 423 `ACCOUNT_LOCKED` |
| POST | `/auth/refresh` | none (refresh cookie) | Rotates the refresh token |
| POST | `/auth/logout` | none | Revokes the session |

## Current user (Phase 2, session required)
| Method | Path | Notes |
|---|---|---|
| GET / PATCH | `/users/me` | PATCH accepts only `name`, `phone` |
| POST | `/users/me/change-password` | `currentPassword, newPassword`; signs out other devices |
| GET | `/users/me/sessions` | Active sessions, `current` flag |
| DELETE | `/users/me/sessions/:id` | Own sessions only, else 404 |
| GET | `/users/me/login-history` | Last 20 attempts |

## Accounts (Phase 3, session required)
Account object: `id, accountNumber, type, nickname, currency, balance, minimumBalance, availableToTransfer, status, frozenBy, createdAt, closedAt` (balances in paise).

| Method | Path | Body | Result |
|---|---|---|---|
| POST | `/accounts` | `type: "SAVINGS"|"CURRENT"`, `nickname?` | 201 account. Any other field (e.g. `balance`) is a 400 |
| GET | `/accounts` | query `includeClosed=true` optional | Own accounts, newest first |
| GET | `/accounts/:id` | | Account plus last 10 status events. 404 if not yours |
| PATCH | `/accounts/:id` | `nickname` | 409 `ACCOUNT_CLOSED` if closed |
| POST | `/accounts/:id/freeze` | `reason?` | 409 `INVALID_STATUS_TRANSITION` unless ACTIVE |
| POST | `/accounts/:id/unfreeze` | `reason?` | 409 unless FROZEN; 403 if frozen by the bank |
| POST | `/accounts/:id/close` | `reason?` | 409 `ACCOUNT_NOT_EMPTY` unless balance is 0; CLOSED is terminal |

## Idempotency (Phase 7)
`POST /transfers`, `POST /accounts/:id/close-and-sweep` and `POST /admin/transactions/:id/reverse` **require** an `Idempotency-Key` header (16-64 characters: letters, digits, `-`, `_`; a UUID is ideal). Re-sending the same key with the same request returns the original response with `Idempotent-Replayed: true` and never repeats the operation. Responses carry `Idempotency-Key` and `Idempotent-Replayed` headers. Errors: 400 `IDEMPOTENCY_KEY_REQUIRED` / `INVALID_IDEMPOTENCY_KEY`; 422 `IDEMPOTENCY_KEY_REUSED` (key used for a different request); 409 `IDEMPOTENCY_KEY_REUSED` (key already used for a transaction after its record expired); 409 `REQUEST_IN_PROGRESS` (`Retry-After: 1`, retry with the same key); 503 `TRANSFER_STATUS_UNKNOWN` (`Retry-After: 5`, retry with the same key, never a new one). Full behaviour table: `IDEMPOTENCY.md`.

## Transfers (Phase 4, session required)
| Method | Path | Body | Result |
|---|---|---|---|
| GET | `/transfers/recipients/:accountNumber` | | `{ accountNumber, holderName (masked), accountType }`. 400 `INVALID_ACCOUNT_NUMBER`, 404 if unknown or closed |
| POST | `/transfers` | `fromAccountId, toAccountNumber, amount` (string rupees, e.g. `"2000.50"`), `description?` (<= 140) | 201 `{ transaction, fromBalanceAfter }` |
| POST | `/accounts/:id/close-and-sweep` | `destinationAccountId` (your own ACTIVE account) | 200 `{ transaction, account }` |

Transaction object: `id, reference, type` (`TRANSFER` or `REVERSAL`)`, purpose, status, amount (paise), currency, description, fromAccountNumber, toAccountNumber, reversalOf` (reference of the transaction a REVERSAL compensates)`, reversedBy` (reference of the reversal, on a REVERSED original)`, reason, failureCode, failureReason, createdAt, completedAt`.

Transfer errors: 400 `SELF_TRANSFER`, `INVALID_ACCOUNT_NUMBER`, validation (any extra field, numeric `amount`); 404 account or recipient not found (also another user's account); 409 `ACCOUNT_FROZEN`, `ACCOUNT_CLOSED`, `RECIPIENT_UNAVAILABLE`, `BALANCE_CHANGED`, `ACCOUNT_EMPTY`, `TRANSACTION_NOT_PENDING`; 422 `INSUFFICIENT_FUNDS` (details: `availableToTransfer`), `AMOUNT_LIMIT_EXCEEDED`; 503 `CONTENTION` or `BUSY` (nothing moved, safe to retry; the response carries `Retry-After: 1`), `TRANSFER_STATUS_UNKNOWN` (**do not retry blindly**; details: `reference`). Rate limits: 30 per minute per user for transfers and for recipient lookups.

## Ledger (Phase 6, session required)
| Method | Path | Query | Result |
|---|---|---|---|
| GET | `/accounts/:id/ledger` | `limit` (1-100, default 20), `beforeSeq`, `type` (`DEBIT`/`CREDIT`) | `{ accountNumber, entries: [{ id, reference, entryType, amount, currency, seq, balanceAfter, counterpartyAccountNumber, description, createdAt }], nextBeforeSeq }`. Newest first; pass `nextBeforeSeq` as `beforeSeq` for the next page. 404 if the account is not yours; 400 for unknown or out-of-range parameters |

There is no endpoint that creates, edits or deletes ledger entries.

## Reconciliation (Phase 6, ADMIN only: 401 anonymous, 403 USER)
| Method | Path | Body | Result |
|---|---|---|---|
| POST | `/admin/reconciliation/run` | `{ deep?: boolean }` | 201 `{ run }` with `status`, counts, `totals`, `discrepancies[]` (`type`, `accountNumber`/`reference`, `expected`, `actual`, `difference`, `detail`). Read-only on balances and ledger; the run is stored with the admin's id |
| GET | `/admin/reconciliation/runs` | `limit` | Recent runs (summaries) |
| GET | `/admin/reconciliation/runs/:id` | | One run with all recorded discrepancies |

## Saved recipients (Phase 9, session required)
| Method | Path | Body | Result |
|---|---|---|---|
| GET | `/beneficiaries` | | `{ beneficiaries: [{ id, nickname, accountNumber, holderName (masked), accountType, available, createdAt }] }`, newest first |
| POST | `/beneficiaries` | `accountNumber` (12 digits), `nickname` (1-40) | 201. 400 `INVALID_ACCOUNT_NUMBER` / `SELF_BENEFICIARY`, 404 unknown or closed account, 409 `BENEFICIARY_EXISTS`, 422 `BENEFICIARY_LIMIT` (100) |
| PATCH | `/beneficiaries/:id` | `nickname` only | 404 if not yours |
| DELETE | `/beneficiaries/:id` | | 404 if not yours |

## Notifications (Phase 9, session required)
| Method | Path | Notes |
|---|---|---|
| GET | `/notifications` | Query: `limit` (1-50, default 20), `before` (a notification id, for the next page), `unread=true`. Returns `{ items, nextBefore, unreadCount }`, newest first. Item: `id, kind, title, message, data, read, createdAt` |
| GET | `/notifications/unread-count` | `{ unreadCount }` |
| POST | `/notifications/:id/read` | Idempotent; 404 if not yours |
| POST | `/notifications/read-all` | `{ updated }` |

Kinds: `TRANSFER_COMPLETED, TRANSFER_FAILED, MONEY_CREDITED, MONEY_DEBITED, ACCOUNT_FROZEN, ACCOUNT_UNFROZEN, LOGIN_NEW_DEVICE, ACCOUNT_LOCKED, PASSWORD_CHANGED, SESSION_COMPROMISED`. Details: `BENEFICIARIES_AND_NOTIFICATIONS.md`.

## History and statements (Phase 8, session required)
| Method | Path | Notes |
|---|---|---|
| GET | `/transactions` | Query (all optional, strict): `direction` ALL/DEBIT/CREDIT, `status` (comma list), `type` TRANSFER/REVERSAL, `accountId`, `from`, `to` (date `2026-03-31` = IST day, or an ISO date-time **with a zone**), `minAmount`, `maxAmount` (rupees), `q` (search, <= 64 chars), `sort` createdAt/amount, `order` asc/desc, `limit` 1-100 (default 20), `cursor`, `includeTotal`. Returns `{ items, hasMore, nextCursor, total? }`. Each item: `id, reference, type, purpose, status, direction` (DEBIT/CREDIT/INTERNAL)`, amount, signedAmount, currency, description, accountNumber, counterparty { accountNumber, holderName (masked) }, createdAt, completedAt, reversalOf, reversedBy, failure` (sender only) |
| GET | `/transactions/:reference` | One transaction plus `statusHistory` and `ledgerEntries` (your side only). 404 if it is not yours |
| GET | `/transactions/export` | CSV of the filtered history (same filters; no `limit`/`cursor`). 422 `EXPORT_TOO_LARGE` above 20,000 rows. Attachment, `no-store` |
| GET | `/accounts/:id/statement?from=&to=&format=` | `format` json (default), pdf or csv. `from` and `to` required, at most 366 days, at most 5,000 entries (422 `STATEMENT_TOO_LARGE`). JSON: `{ account, holderName, period, openingBalance, closingBalance, totalCredits, totalDebits, entryCount, entries[] }` in paise. 500 `STATEMENT_INTEGRITY` if the ledger does not add up |

Errors: 400 `VALIDATION_ERROR`, `INVALID_DATE`, `INVALID_DATE_RANGE`, `INVALID_AMOUNT_RANGE`, `INVALID_CURSOR`, `PERIOD_TOO_LONG`; 404 not your account or transaction; 429 for exports (10 a minute per user). Details: `HISTORY_AND_STATEMENTS.md`.

## Reversal (Phase 7, ADMIN only: 401 anonymous, 403 USER; requires Idempotency-Key)
| Method | Path | Body | Result |
|---|---|---|---|
| POST | `/admin/transactions/:id/reverse` | `{ reason }` (3-200 chars) | 201 `{ reversal, original }`: a new COMPLETED `REVERSAL` transaction and the original now `REVERSED`. Errors: 404 unknown id; 409 `ALREADY_REVERSED`, `NOT_REVERSIBLE` (failed/pending transaction, a reversal, an account closure), `REVERSAL_INSUFFICIENT_FUNDS` (receiver already spent the money), `RECIPIENT_UNAVAILABLE`/`ACCOUNT_CLOSED` |

## Admin (placeholder until Phase 10)
`GET /admin/ping` requires role ADMIN (401 anonymous, 403 USER).

## Admin and analytics
All `/api/admin` routes need an ADMIN session. Status changes need `{ "reason": "5 to 200 characters" }`.

- `GET /admin/overview`, `/admin/suspicious`, `/admin/audit-logs`
- `GET /admin/users`, `/admin/accounts`, `/admin/transactions` (paged with `page`, `limit`) and each with `/:id`
- `POST /admin/accounts/:id/freeze`, `/unfreeze`
- `POST /admin/users/:id/suspend`, `/reactivate`
- `POST /admin/transactions/:id/reverse` (needs `Idempotency-Key`)
- `GET /analytics`: the signed-in user's own figures
