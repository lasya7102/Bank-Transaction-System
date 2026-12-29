# Interview preparation

Study notes on the code in this repository. The answers are outlines: say them only after you have read the files and tried the exercise, and describe the project honestly (it was built with AI help). Paths are under `backend/src/`.

## 1. Money as integer paise
- **Problem:** floating point cannot hold most decimals exactly (0.1 + 0.2 is not 0.3).
- **How:** `utils/money.js` `rupeesToPaise` parses a string into a whole number.
- **Alternatives and trade-off:** MongoDB `Decimal128` suits many decimal places or currencies; integers are simpler but need formatting at the edges.
- **Q: Why is `amount` a string in the API?** A JSON number is already a float by the time the server reads it.
- **Exercise:** send `"10.005"` and a numeric `10` to a transfer. Find the line that refuses each.

## 2. Atomic transfer
- **Problem:** a crash between debit and credit would lose money.
- **How:** `services/transfer.service.js` runs both inside `utils/runTransaction.js`. The debit is one conditional update: owner, ACTIVE status and balance at least minimum plus amount.
- **Alternative:** a saga with compensating steps, needed across databases but not inside one.
- **Trade-off:** requires a replica set, and conflicting transactions abort.
- **Q: Why not read the balance, check it, then update?** Two requests can both read the old balance and both spend it.
- **Exercise:** run `npm run demo:concurrency` and explain each naive result. In a throwaway branch remove the balance condition and see which tests fail.

## 3. Hot accounts and the queue
- **Problem:** MongoDB aborts conflicting transactions instead of queuing them; 100 requests once gave 8 successes and 92 "busy".
- **How:** `utils/keyedMutex.js` makes transfers on the same account wait in line, locking in sorted order to avoid deadlock.
- **Alternatives:** more retries (wasted work), a Redis lock or a job queue (more infrastructure).
- **Q: What happens with two servers?** Each has its own queue. The database still protects the money, but conflicts and retries return.
- **Q: Is the queue what prevents overspending?** No. The conditional update does; the queue improves success rate.
- **Exercise:** run `npm run load`, then `TRANSFER_LOCKING=off npm run load`, and compare the status codes.

## 4. Idempotency
- **Problem:** a client that times out cannot know whether the payment happened.
- **How:** `services/idempotency.service.js` `run` claims the key with a unique-index insert, stores a hash of the request and replays the stored answer. Transactions also have a unique (user, key) index.
- **Trade-off:** clients must keep the same key while the result is uncertain; duplicates wait, and get 409 `REQUEST_IN_PROGRESS` if the original is slow.
- **Q: Same key, different amount?** 422, nothing happens.
- **Q: Why a unique index rather than "find, then insert"?** Two requests can both find nothing.
- **Exercise:** send one request twice and find the `Idempotent-Replayed` header.

## 5. Double-entry ledger and reconciliation
- **Problem:** a balance alone does not explain how it got there.
- **How:** each transfer writes one DEBIT and one CREDIT in the same transaction. `services/reconciliation.service.js` checks opening + credits - debits against the stored balance and never repairs anything.
- **Trade-off:** more writes and storage. Someone with raw database access can still edit entries; reconciliation detects it.
- **Q: How do you fix a wrong transfer?** A reversal adds compensating entries (`services/reversal.service.js`); history is not edited.
- **Exercise:** change one ledger amount in a local database, run `npm run reconcile`, and explain every finding.

## 6. Crash recovery and notifications
- **Problem:** the server can die between any two steps.
- **How:** the money step is all or nothing; abandoned PENDING rows are failed by the recovery job (`npm run recover`). A `notifyPending` flag is set in the same update that completes a transaction, so a missed notification is sent later.
- **Alternative:** an outbox collection with a message broker.
- **Q: Can a notification failure undo a transfer?** No, it is sent after commit.
- **Exercise:** trace `notifyPending` from where it is set to where it is cleared.

## 7. Authentication
- **How:** `services/auth.service.js`: short access token and longer refresh token in HTTP-only cookies, only a hash of the refresh token stored, rotated on each use. Reuse of an old token revokes the session. Each request checks the session is still active.
- **Trade-off:** a database lookup per request buys immediate logout, which pure stateless JWT cannot give.
- **Q: Why not localStorage?** Any injected script can read it.
- **Q: Do cookies create a CSRF risk?** Yes in principle. This app uses SameSite cookies plus an Origin check on writes (`middleware/originCheck.js`), with no CSRF token. Say so plainly.
- **Exercise:** replay an old refresh cookie with curl and watch the session end.

## 8. Authorization and audit
- **How:** `middleware/requireRole.js` guards admin routes and records refusals. `services/admin.service.js` `setAccountStatus` saves the status change and its audit record in one transaction.
- **Trade-off:** if the audit write fails, the freeze fails too. For sensitive actions that is intended.
- **Q: Is hiding the Admin link security?** No, the server check is.
- **Exercise:** add `ip` to the audit line shown on the Admin page.

## 9. Pagination and statements
- **How:** `services/history.service.js` pages by a cursor on (createdAt, id); statements are built from the ledger in one snapshot.
- **Trade-off:** cursors stay fast on deep pages but cannot jump to page 50. The admin lists use skip/limit for simplicity, which slows on deep pages.
- **Q: Why include the id in the cursor?** Timestamps can tie, causing skipped or repeated rows.
- **Exercise:** convert the admin transactions list to cursor pagination.
