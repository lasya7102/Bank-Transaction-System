# Phase progress

| # | Phase | Status |
|---|-------|--------|
| 1 | Project setup and architecture | **Done** |
| 2 | Database design and authentication | **Done** |
| 3 | Account management | **Done** |
| 4 | Money transfer engine | **Done** |
| 5 | Concurrency and atomic operations | **Done** |
| 6 | Double-entry ledger and reconciliation | **Done** |
| 7 | Idempotency and failure recovery | **Done** |
| 8 | Transaction history and statements | **Done** |
| 9 | Beneficiaries and notifications | **Done** |
| 10 | Admin dashboard and analytics | Not started |
| 11 | Frontend integration and polish | Not started |
| 12 | Security, concurrency testing, performance | Not started |

## Phase 1: what was built and verified
- Backend skeleton: validated config, DB connection pool, central error handling, request ids, Helmet, CORS allow-list, body-size limit, rate limiter, health endpoints, graceful shutdown.
- Money utilities using integer paise.
- Frontend skeleton: Vite, Tailwind, router, light/dark theme, app shell, API client, live System status page.
- **Tests: 23 passing** (money utils, API foundation, real MongoDB transaction commit and rollback) against a real single-node replica set (MongoDB 8.3.18).
- Manually verified: real server boots; `/api/health/ready` runs a real transaction; Vite proxy reaches the API; startup aborts with a clear message on a standalone MongoDB.

## Known limitations at the end of Phase 1
- No models, auth, accounts or transfers yet. The frontend shows only the System status page.
- `docker-compose.yml` is untested (no Docker in the build sandbox).
- The frontend was build-checked and the dev server/proxy were exercised with curl; it was not opened in a real browser.
- The rate limiter is configured but not load-tested. It is disabled when `NODE_ENV=test`.
- Mongoose is pinned to v8: Mongoose 9 / driver 7.9 sent an empty client handshake under Jest in this setup. This is a test-tooling issue, not a financial one.

## Manual checklist for Phase 1
1. Start MongoDB as a replica set; `npm test` in `backend/` -> 23 passed.
2. `npm run dev` in `backend/`; open http://localhost:5000/api/health/ready -> `transactions: true`.
3. Start MongoDB **without** `--replSet` and run the backend -> it exits with the "standalone server" message.
4. `npm run dev` in `frontend/`; open http://localhost:5173 -> three green rows; stop the backend and press "Check again" -> a red error message.
5. Toggle dark mode, reload -> the choice persists.


## Phase 2: what was built and verified
- Models: `User`, `Session`, `LoginHistory` with unique/TTL/compound indexes (see `docs/DATABASE_DESIGN.md`).
- Registration, login, logout, refresh with rotation and reuse detection, session list/revoke, password change (revokes other sessions in a DB transaction), profile update, login history, lockout, rate limiting, RBAC, admin creation script.
- Frontend: Login, Register, Profile and security pages, auth context, protected routes, single-flight token refresh.
- **Tests: 45 passing** (23 from Phase 1 + 22 new) on a real replica set. Two deliberate code mutations (removing the refresh-hash check; removing `.strict()`) made the relevant tests fail, then were reverted.
- Verified live through the Vite proxy with a cookie jar: register, me, refresh, 403 for USER on admin route, logout, 401 after logout; admin script and admin login.

## Known limitations after Phase 2
- Frontend was build-checked and its API calls exercised with curl; the pages themselves were **not opened in a browser**.
- Not built: email verification, password reset, login-alert notifications (Phase 9), admin audit log (Phase 10). `/api/admin/ping` is a placeholder.
- CSRF relies on SameSite cookies and CORS, with no token. `trust proxy` is not configured. See `docs/AUTHENTICATION_AND_SECURITY.md`.
- Auth latency/throughput not measured yet (Phase 12).

## Manual checklist for Phase 2
1. `npm test` in `backend/` -> 45 passed.
2. Register in the UI; you land on System status. Reload: still logged in.
3. Profile: change name and phone; change password with a wrong current password (error) and a correct one.
4. Log in from a second browser; in browser 1 open "Active sessions" and sign out browser 2; browser 2's next click returns to the login page.
5. Enter a wrong password 5 times; the 6th attempt with the correct password is refused (locked).
6. Log out; pressing Back must not show private pages' data.
7. `npm run create-admin`, log in as admin, `GET /api/admin/ping` -> 200; as a normal user -> 403.


## Phase 3: what was built and verified
- `Account` model, 12-digit account numbers with a Luhn check digit and bounded collision retry, per-type minimum balance, status workflow with embedded audit history, three layers of balance protection (including a MongoDB collection validator).
- API: create, list, detail, rename, freeze, unfreeze, close (`docs/API_DOCUMENTATION.md`). Service function `changeStatus` already supports admin actors for Phase 10.
- Frontend: Accounts page with balance cards, status badges, open-account form, freeze/unfreeze and two-step close.
- **Tests: 67 passing** (45 earlier + 22 new). Highlights: 30 parallel account creations give 30 distinct numbers; forced number collisions retry and then give up after 5 attempts; 10 simultaneous freezes give exactly one success; freeze racing close always ends CLOSED once; MongoDB itself rejects negative/fractional balances.
- Four deliberate code breakages (ignore balance on close, ignore ownership, allow customer to lift an admin freeze, drop the status filter) were each caught by tests, then reverted.
- Verified live over HTTP: open, freeze, repeat freeze (409), close with money (409), balance injection (400).

## Known limitations after Phase 3
- **Frozen and closed accounts are not blocking anything yet.** The statuses exist, but transfers do not exist until Phase 4, which is where those rules are enforced and tested.
- **Closing needs a zero balance, but minimum balance prevents reaching zero by an ordinary transfer** (a Savings account must keep Rs 100). A "transfer everything and close" path is needed. This is an open design decision for Phase 4.
- There is no deposit feature. Money enters the system only through the demo `OPENING_BALANCE_PAISE` setting.
- No cap on accounts per user (opening is rate-limited instead); a count-then-insert cap would be racy.
- Frontend pages were build-checked only, not opened in a browser.
- The admin-freeze rule is tested at service level; the admin HTTP routes come in Phase 10.

## Manual checklist for Phase 3
1. `npm test` in `backend/` -> 67 passed.
2. Accounts page: open a Savings and a Current account; each shows Rs 10,000.00 (demo setting) and a different minimum.
3. Freeze one: badge turns FROZEN, the Freeze button becomes Unfreeze. Unfreeze it.
4. Try Close on an account with money: a clear error appears and the status is unchanged.
5. Tick "Show closed accounts" only after closing one (needs a zero balance, so use the database for now).
6. In mongosh try `db.accounts.updateOne({}, {$set:{balance:-5}})`: MongoDB rejects it.


## Phase 4: what was built and verified
- `Transaction` model with immutable fields, unique reference, and the PENDING/COMPLETED/FAILED/REVERSED state machine (guarded by `assertTransition`).
- Transfer engine: validate, durable PENDING row, one MongoDB transaction containing the atomic conditional debit, the credit and PENDING->COMPLETED. Fixed write order. Bounded retry (6) of transient errors only. Unknown-commit resolution by reading the stored status. Failure recorded outside the rolled-back transaction.
- Close-and-sweep (compare-and-swap on the balance), recipient lookup with masked name, per-user rate limits.
- Frontend: Transfer page (form, review, processing, success, failure, and an "unknown result" state that tells the user not to resend), "Move funds and close" in the account card.
- **Tests: 106 passing** (67 earlier + 39 new), including the spec's tests 1, 2, 3, 7, 8, 9: successful transfer, insufficient funds, simultaneous 8,000/7,000, rollback after the first balance update, frozen sender, unauthorized access.
- **Deliberate breakages, all caught:** debit without the balance condition; debit ignoring account status; credit into closed accounts; and a realistic read-check-update race (check before the transaction), caught both with and without the database balance validator. My first version of that last breakage was *not* caught, because the check sat inside the retried transaction and so re-ran on fresh data. That is documented in `MONEY_TRANSFER_FLOW.md`.
- Verified live over HTTP: preview, transfer of 2000.50, insufficient funds, numeric amount refused, sweep.

## Known limitations after Phase 4
- **Hot-account contention (to fix in Phase 5).** 100 simultaneous Rs 200 transfers from one Rs 10,000 account: **8 succeed, 92 return 503 CONTENTION** (3 of 3 runs). Money stayed consistent every time. Spec test 4 ("never exceed") would pass, but throughput under contention is poor.
- **No idempotency yet (Phase 7):** a client retry after a timeout would transfer twice. No ledger yet (Phase 6), no reversals or recovery sweeper (Phase 7), no history or notifications (Phases 8-9).
- Frontend pages build-checked only, not opened in a browser.
- The `Transaction` rows of rejected attempts are kept, so a malicious user could create many; they are rate-limited (30/min) but retention/cleanup is not designed yet.

## Manual checklist for Phase 4
1. `npm test` in `backend/` -> 106 passed.
2. Register two users in two browsers; note user B's account number on the Accounts page.
3. User A: Transfer money -> enter B's number; the review step shows B's masked name; confirm; success shows a reference and the new balance.
4. Accounts page for both users: A decreased and B increased by the same amount.
5. Try more than the available amount: a clear "insufficient funds" failure, balances unchanged.
6. Freeze A's account, try to send: refused. Another user's account number must never appear as a "from" option.
7. In a Savings account choose "Move funds & close", pick your other account; the source shows CLOSED (see "Show closed accounts") and the other account gained the whole balance.
8. Stop the backend, press Confirm on a transfer: you should see the "could not confirm" warning, not a success.


## Phase 5: what was built and verified
- Fixed the Phase 4 weakness: bounded per-account FIFO queue (`KeyedMutex`) around each transfer's transaction; sorted key acquisition (no deadlock); queue cap and wait timeout return 503 `BUSY` with `Retry-After`, record `FAILED(BUSY)` and move no money.
- Metrics counters (attempts, retries, contention, queue waits and depth), tunables in `.env` (`TRANSFER_LOCKING`, `LOCK_MAX_QUEUE`, `LOCK_WAIT_TIMEOUT_MS`, `TXN_MAX_ATTEMPTS`).
- `npm run demo:concurrency`: naive read-modify-write loses updates (Rs 10-20 received of Rs 1,000), naive check-then-debit double-spends (100 succeed, balance -Rs 10,000), the engine gives exactly 50/50.
- **Spec test 4 passes exactly:** 100 simultaneous Rs 200 debits from Rs 10,000 -> 50 succeed, 50 refused for funds, 0 retries, sender Rs 0, receiver +Rs 10,000, 50 COMPLETED + 50 FAILED rows, 0 PENDING. It also passes with the queue OFF (database-only protection): never overspends, always consistent, but only 8-16 succeed at 6 attempts.
- **Tests: 123 passing** (106 + 17 new: 8 mutex unit tests, 9 concurrency integration tests including random storms and a reusable consistency check that compares every balance with the sum of COMPLETED transactions). 6 repeated runs of the new tests were all green.
- Deliberate breakages, all caught: queue disabled (6 tests fail), a mutex that never waits (9 fail), debit without the balance condition (4 fail).
- Full write-up with measured numbers and limits: `docs/CONCURRENCY_AND_RACE_CONDITIONS.md`.

## Known limitations after Phase 5
- **The queue is per Node process.** With several server processes the database layers still keep money correct but contention returns (see the "queue off" numbers). A shared lock was deliberately not added.
- Timings are from a sandbox with a one-node replica set. They show behaviour, not capacity; real load testing and the performance report are Phase 12.
- Not yet: ledger entries and reconciliation (Phase 6), idempotency, reversals and the PENDING recovery sweeper (Phase 7). A client retry after a timeout can still double-pay until Phase 7.
- No frontend changes in this phase; 503 BUSY/CONTENTION are shown by the existing "not completed, no money was moved" message.

## Manual checklist for Phase 5
1. `npm test` in `backend/` -> 123 passed.
2. `npm run demo:concurrency` -> two WRONG rows (naive approaches) and three CORRECT rows.
3. In `.env` set `TRANSFER_LOCKING=off`, rerun the demo and `npm test -- concurrency`: the engine rows stay CORRECT but report many DB retries and 503s.
4. Set `LOCK_MAX_QUEUE=2` and fire many simultaneous transfers from one account: some get 503 BUSY with a Retry-After header; check the database: no PENDING rows, balances equal the completed transfers.


## Phase 6: what was built and verified
- `LedgerEntry` model: append-only, immutable fields, gap-free per-account `seq` (incremented by the same atomic update as the balance), `balanceAfter`, unique `{account, seq}` and `{transaction, entryType}` indexes, plus a MongoDB collection validator.
- Posting inside the transfer and close-and-sweep transactions: one DEBIT and one CREDIT, equal amounts, rolled back together with the balances.
- Immutability: model hooks block 14 update/delete paths including `bulkWrite`; no HTTP route can change entries.
- Reconciliation (`npm run reconcile`, admin API): per-account balance, sequence and running-balance checks at snapshot isolation, optional deep replay, plus global double-entry, missing/orphan entry, zero-sum and money-conservation checks. Read-only; results stored in `reconciliationruns`.
- Ledger API (`GET /accounts/:id/ledger`, keyset pagination, type filter) and a ledger page in the UI; admin reconciliation endpoints.
- **Tests: 144 passing** (123 + 21 new), stable over 3 consecutive full runs. All storms in the concurrency tests now also assert 2 entries per completed transaction and a CLEAN deep reconciliation. Spec test 11 (reconciliation) is covered, and the ledger part of test 4 ("all ledger entries and balances must remain consistent") is covered by the shared consistency check.
- Tampering detected and reported (never repaired): edited amount, deleted entry, edited balance, injected orphan entry, completed transaction without entries.
- Reconciliation ran 7 times during an 80-transfer storm with zero false alarms.
- Deliberate breakages, all caught: ledger never posted, debit-only posting, immutability hooks removed, reconciliation ignoring balances, entries written outside the transaction, sequence not incremented atomically.
- Live check: real transfers, ledger API output, `npm run reconcile` CLEAN (exit 0); after editing one amount in MongoDB it reports 6 discrepancies and exits 1.

## Known limitations after Phase 6
- **Immutability is enforced by the application and detected by reconciliation, not physically prevented** against someone with raw database write access. Production should also restrict the application's database user to insert/find on `ledgerentries` (documented, not set up).
- Opening balances have no ledger entries (explicit `openingBalance` approach). Dev databases from before Phase 6 must be reset.
- Global reconciliation checks run in one snapshot transaction (60 s limit); very large ledgers should be checked per account. Not load-tested (Phase 12).
- Not yet: idempotency, reversals (compensating entries), PENDING recovery sweeper (Phase 7); history/statements (Phase 8); notifications (Phase 9); admin audit log and dashboard (Phase 10).
- The ledger page was build-checked only, not opened in a browser. No admin UI for reconciliation yet.

## Manual checklist for Phase 6
1. Use a fresh database. `npm test` in `backend/` -> 144 passed.
2. Make two or three transfers in the UI, open Accounts -> "View ledger": each transfer shows as a Debit on one account and a Credit on the other, with the same reference, and "Balance after" matching the account balance.
3. `npm run reconcile` -> CLEAN, exit code 0.
4. In `mongosh`: `db.ledgerentries.updateOne({seq:1,entryType:"DEBIT"},{$set:{amount:1}})`, then `npm run reconcile -- --deep` -> DISCREPANCIES, exit code 1, naming the account and transaction. Nothing is repaired.
5. In the Node REPL or a test, try `LedgerEntry.deleteMany({})` through the model: it throws `LEDGER_IMMUTABLE`.
6. As an admin, `POST /api/admin/reconciliation/run`; as a normal user the same call returns 403.


## Phase 7: what was built and verified
- **Idempotency:** mandatory `Idempotency-Key` on transfers, close-and-sweep and reversals. Claimed with a unique-index insert; duplicates wait then replay; different request under a used key -> 422; pre-validation errors release the key; failures after a transaction exists are final; unknown commits keep the key (`UNCERTAIN`); crashed owners are taken over or recovered. Second, independent database guarantee: unique partial index on `(initiatedBy, idempotencyKey)` in `transactions`. Records expire after 24 h (TTL).
- **Reversal:** `POST /api/admin/transactions/:id/reverse` posts a compensating REVERSAL transaction, two new ledger entries and flips the original to REVERSED atomically; original rows and entries are untouched; refused (never overdraws) if the receiver spent the money; one reversal per original (atomic flip + unique partial index).
- **Recovery:** `jobs/recovery.js` (periodic and `npm run recover`) fails abandoned PENDING rows with conditional updates (safe against a still-running transfer), finishes stuck idempotency records, and waits at most 1 s on locked rows.
- **Frontend:** the UI creates one key per transfer attempt, keeps it while the result is uncertain, and offers "Check status" which re-sends with the same key (cannot pay twice).
- **Tests: 183 passing** (144 + 39 new). Spec tests 5 (10 sequential duplicates), 6 (10 simultaneous duplicates), 10 (reversal) are covered, plus crash points, 100-request duplicate storm, uncertain commits, sweeper races. 5 consecutive runs of the new tests were all green.
- Deliberate breakages, all caught: hash check removed, key not released after validation failure, stored responses not replayed, transactions not remembering keys, reversal not flipping the original, reversal allowed to overdraw, reversal posting no ledger entries, sweeper without the PENDING re-check, sweeper ignoring age, validator re-applied at startup. Two of them first SURVIVED (stored-response replay; sweeper re-check) because my tests were too weak, so I strengthened the tests until they were caught.
- **Real crash drills (kill -9 with 150 concurrent transfers):** consistent every time; recovery failed 10 and then 25 half-finished PENDING transfers and finalised their idempotency records; deep reconciliation CLEAN with money conserved. The drills found a real bug (server startup and recovery hung about 60 s after a crash because the startup `collMod` waited behind orphaned transactions), now fixed and tested. Details and caveats: `docs/FAILURE_HANDLING.md`.

## Known limitations after Phase 7
- Only the three money endpoints are idempotent (account creation is not).
- With default thresholds a crashed attempt stays PENDING up to 5 minutes (`PENDING_STALE_MS`); retries in that window are told to wait.
- A crashed process's open transactions can briefly hold locks on affected accounts until MongoDB aborts them (default 60 s); transfers touching them may get 503 during that window. Not measured end to end.
- The kill -9 drill is manual (not an automated test). Frontend changes build-checked only, not opened in a browser.
- Not yet: history and statements (Phase 8), notifications (Phase 9), admin dashboard, audit log and analytics (Phase 10), load tests and the performance report (Phase 12).

## Manual checklist for Phase 7
1. `npm test` in `backend/` -> 183 passed.
2. `curl` a transfer twice with the same `Idempotency-Key`: identical body, second has `Idempotent-Replayed: true`, balance moved once. Change the amount, keep the key: 422.
3. In the UI make a transfer, then stop the backend before pressing Confirm: you get "We could not confirm". Restart the backend and press "Check status": the result appears and the balance changed only once.
4. As admin, reverse a transfer: both balances return to their old values, the original shows REVERSED, the ledger page shows 4 entries; `npm run reconcile -- --deep` -> CLEAN. Reversing again -> 409.
5. Start the server with `NODE_ENV=test`, fire ~150 concurrent transfers with fresh keys, `kill -9` it, then `PENDING_STALE_MS=1 IDEMPOTENCY_STALE_MS=1 npm run recover` and `npm run reconcile -- --deep`.


## Phase 8: what was built and verified
- **History API:** filters (direction, status, type, account, IST date range, amount range), search (reference prefix, description substring, account-number prefix; text escaped), sort by date or amount, **keyset cursor pagination** (stable under new inserts, ties broken by `_id`), optional total, transaction detail with the user's own ledger lines. Visibility rules: senders see all their attempts, receivers only money that arrived, refused reversals and admin notes are hidden.
- **Statements:** per account and period from the ledger, in one snapshot transaction, with an **integrity check** (no statement is produced if opening + credits - debits does not match the ledger); JSON, streamed CSV and a multi-page PDF with running balances and "Page n of N".
- **CSV export of the history**, streamed in batches; **spreadsheet formula injection neutralised**.
- **Frontend:** Transactions page (filters, debounced search, sortable columns, Newer/Older paging, Export CSV), transaction detail, Statement page with PDF/CSV downloads.
- **Tests: 217 passing** (183 + 34 new). Highlights: a walk through every page for 4 sort/order combinations (with ties) returns the exact order with no repeats or gaps; a transfer landing between pages causes neither; forged cursors are refused; `explain` shows no collection scan and about one page of documents examined on 6,000 + 6,000 seeded rows, at page 1 and 5,000 rows deep; CSV with 1,200 rows streams in batches; 12 statements requested during a 60-transfer storm are all consistent; PDF text read back with `pdftotext`; a tampered ledger refuses every statement format.
- **Real measurement** (MongoDB `explain`, 20,000 transactions): keyset pages examine 21-22 documents at any depth; offset paging at the same depth examines 9,991.
- Deliberate breakages, all caught (10): receivers seeing failed transfers; refused reversals visible; keyset ignoring ties; search used as a regex; CSV sanitiser removed; statement integrity check removed; dates cut at UTC; opening balance ignoring history; cursor trusted; another user's account accepted as a filter.
- PDF output was rendered to images and inspected (first and last page) as well as text-checked.

## Bugs found and fixed during Phase 8
- A date-time range whose `from` and `to` were the **same instant** was wrongly rejected (the check treated an inclusive `to` like an exclusive one). Fixed and tested.
- `pdfkit` 0.21 pulls in an ES-module-only font library that Jest cannot load (the same class of tooling problem as Mongoose 9 in Phase 1); pinned to `0.15.2` exactly.
- My first query-plan measurement showed full collection scans because the scratch script had dropped the database and Mongoose does not rebuild indexes afterwards (a script bug, not an application bug). Re-measured properly; the lesson is documented in `PERFORMANCE_OPTIMIZATION.md`.

## Known limitations after Phase 8
- Search scans the user's own rows (no text index); amount sort reads all the user's rows. Fine per user, not for a customer with millions of transactions.
- PDF: Latin-1 text only (other scripts print as `?`), money shown as `Rs.`; layout checked in one renderer. The PDF-content tests need `pdftotext` and skip without it.
- Statement caps: 5,000 entries and 366 days; history CSV cap 20,000 rows.
- Frontend pages were build-checked only, not opened in a browser. Download links rely on the session cookie (same-origin).
- Performance numbers are query-plan statistics from a sandbox. Load testing, P95 latency and throughput are Phase 12.
- Not yet: beneficiaries and notifications (Phase 9), admin dashboard, audit log and analytics (Phase 10).

## Manual checklist for Phase 8
1. `npm run sync-indexes` on any existing database, then `npm test` -> 217 passed.
2. Make five or six transfers (one too large so it fails). **Transactions**: the failed one shows for you but not for the recipient.
3. Try "Money out", a status filter, a date range, min/max amount, the search box (a reference, a word from a description, `.*`), and the Date/Amount column sorts. Page with Older / Newer.
4. **Export CSV**; open it in a spreadsheet. Send a transfer with description `=1+1` first: the cell must show `'=1+1` as text, not `2`.
5. **Accounts -> Statement**: pick a period, check opening + credits - debits = closing, download the PDF and CSV and compare the figures.
6. In `mongosh` edit one ledger amount, reload the statement: it is refused. Undo/reset the database afterwards.


## Phase 9: what was built and verified
- **Saved recipients:** add / view / rename / delete; the recipient account is validated (check digit, exists, not closed, not your own); **duplicates are impossible** (unique index `{user, accountNumber}`; 8 simultaneous adds create one); everything is scoped to the logged-in user; names are live and masked; unavailable recipients are flagged. UI: a Saved recipients page, "Send money" shortcut, and a picker on the Transfer form.
- **Notifications:** ten kinds covering money credited/debited, transfer completed/failed, account frozen/unfrozen, new-device sign-in, lockout, password change, suspected token theft.
- **Post-commit outbox:** `notifyPending` is set atomically with COMPLETED/FAILED; notifications are written after the commit in the background; the recovery job finishes any that were missed; a unique `dedupeKey` makes repeats harmless. A notification failure cannot undo or delay a transfer.
- API (list with id cursor, unread counter, mark read, read-all) and a Notifications page with a 30-second polled unread badge.
- **Tests: 248 passing** (217 + 31 new). Highlights: dispatch only ever sees an already-committed row; a rolled-back or uncommitted transfer creates no "completed/credited" notification; with the notification store failing the transfer still succeeds and the notification arrives later, once; a crash after commit is repaired by recovery; 6 concurrent deliveries create 2 notifications; 10 duplicate requests produce 2 notifications; 20 simultaneous wrong passwords give one lockout alert.
- Deliberate breakages, all caught (10): see `docs/BENEFICIARIES_AND_NOTIFICATIONS.md`.
- **Real `kill -9` drill:** 100 concurrent transfers; after the crash 3 completed (one lacking its notification) and 16 PENDING; after recovery 22 notifications = 3 x 2 + 16 x 1, nothing owed, none duplicated, a second run changed nothing.

## Bugs found and fixed during Phase 9
- Failed logins already in flight when an account was locked re-started the counter, re-locked the account (extending the lock) and sent a second alert. Failed logins are no longer counted while locked. (Found because the 20-parallel-guesses test failed intermittently, not on every run.)
- The recovery sweeper failed abandoned transfers without telling the sender until a later 15-second pass; it now dispatches immediately. The recovery job also waits for the background writes it starts, so the CLI cannot exit early.

## Known limitations after Phase 9
- Account and security alerts are written right after their atomic operation (with one retry), so they can be lost if the server dies in that instant; money notifications cannot.
- "New device" is based on the User-Agent only. In-app only: no email/SMS/push (polling every 30 s).
- The beneficiary cap (100) is soft under a burst. Transfers still take an account number: the saved recipient is a shortcut, not a different API.
- Notification background writes cost a few extra queries per transfer; load impact is a Phase 12 measurement. Frontend pages build-checked only, not opened in a browser.
- Not yet: admin dashboard, audit log and analytics (Phase 10); full browser polish (Phase 11); load tests and the performance report (Phase 12).

## Manual checklist for Phase 9
1. `npm test` in `backend/` -> 248 passed. Restart the server once so the new indexes are created.
2. Saved recipients: add a friend's account number (their masked name appears as you type 12 digits); add it again (refused); rename; delete; try your own account number (refused).
3. Send money to them (via "Send money"). In the other browser: a "Money credited" notification and an unread badge appear within 30 s (or reload); open it to mark it read.
4. Make a transfer fail (too much money): you get "Transfer failed ... No money was moved"; the recipient gets nothing.
5. Freeze/unfreeze an account, change your password, sign in from a second browser: each produces a notification.
6. Crash drill: `NODE_ENV=test npm start`, fire many transfers, `kill -9` it, wait 16 s, `npm run recover`: every completed transfer has its two notifications, every abandoned one has a failure notice.

## Phase 10: IN PROGRESS (code below has NOT been run; syntax check only)
The uploaded Phase 9 ZIP held no earlier Phase 10 code, so this was written fresh.
- Added: AuditLog model and service, denied-access auditing, GET /api/admin/overview, /users, /audit-logs, audited freeze/unfreeze, tests/admin.test.js.
- Resume here: `cd backend && npm ci && npm test` (MongoDB replica set needed). Expect 248 older tests plus the new ones; fix failures first.
- Then: reversal audit inside the reversal transaction; admin account and transaction lists and details; user details; user status (no such field yet); suspicious-activity rules; user analytics; admin and analytics frontend; update API, database and security docs.

### Phase 10, second slice (also NOT run)
- Added: reversal audit (same transaction), admin account/transaction lists, suspicious rules, GET /api/analytics, Admin and Dashboard pages.
- Remaining: tests for reversal audit, suspicious thresholds and analytics totals; admin detail views and search UI; user status; recording failed reversals; docs.

## Verification run (replaces the "NOT run" notes above)
- MongoDB 8.3.18 replica set: 255/256 passed. The idempotency STORM test hit the 10 s duplicate wait on a 1-CPU machine (34 x 409 REQUEST_IN_PROGRESS); it passes with IDEMPOTENCY_WAIT_MS=60000.

## Phase 11: IN PROGRESS
- Done: mobile menu, confirm dialog and toast on admin freeze/unfreeze, skeletons on Admin and Dashboard.
- Browser-checked (headless Chromium): register, and Dashboard at 1200px and 375px. Nothing else.
- Remaining: skeletons/toasts/confirmations on older pages, keyboard and form review, dark mode and every other flow in a browser.

### Phase 11 browser pass (headless Chromium)
- Passed: UI transfer, same-account block (new), admin freeze with dialog and toast, dark mode on Admin, phone menu, no sideways scroll at 375px on 8 pages, no page errors.
- Not yet checked: login/logout, token refresh, statements and downloads, ledger page, saving a beneficiary, keyboard navigation.
- Resume with: remaining checks above, then Phase 10 leftovers, then Phase 12 load testing.

### Later checks
- Browser: logout, login, access-cookie refresh, empty ledger page, PDF/CSV statement responses, own-account recipient refusal. Keyboard navigation still unchecked.

## Phase 12: IN PROGRESS
- Done: scripts/load.js and first results (docs/PERFORMANCE_OPTIMIZATION.md).
- Remaining: duplicate-request scenario, retries and queue-wait metrics, pool behaviour, two-instance run.
- Also open: Phase 10 leftovers, security review, deployment files, README, INTERVIEW_PREPARATION.md.

## Production review (partial)
- Mongoose 8 -> 9 (driver advisories); npm audit 0; 256/256 with IDEMPOTENCY_WAIT_MS=60000. Added TRUST_PROXY and deployment files (untried on real services).
- Remaining: CSRF token decision, database permissions, `new:` deprecation warnings, two-instance and duplicate load tests, Phase 10 leftovers.

- Added Origin check (CSRF), duplicate and two-process load scenarios. Remaining: database user permissions, `new:` warnings, Phase 10 leftovers, README.

## Final pass
- Phase 10 leftovers done: user suspension, admin details and search, failed-reversal audit. README, API and deployment docs updated. Still unverified: real deployment, restricted database role, keyboard navigation.
