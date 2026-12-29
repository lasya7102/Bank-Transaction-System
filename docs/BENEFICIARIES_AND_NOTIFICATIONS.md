# Beneficiaries and notifications (Phase 9)

## Part 1: Saved recipients (beneficiaries)

### What it is, and what it is not
A beneficiary is a **contact-book entry**: "Ravi (rent) = account 4918 7279 9523". It holds no money and grants no permission. A transfer to a saved recipient is an ordinary transfer to an account number, which is why the transfer API still takes `toAccountNumber`: a retry of a completed transfer (same idempotency key) must give the original answer even if the contact was deleted in between. The UI fills the number in from the saved entry (the picker on the Transfer form, or **Send money** on the Saved recipients page, which opens `/transfer?to=<number>`).

### Rules (all enforced on the server)
| Rule | How |
|---|---|
| Recipient must be a real, receiving account | Check digit, existence, not CLOSED (a frozen account can still receive, so it is allowed). 400 `INVALID_ACCOUNT_NUMBER`, 404 otherwise |
| Not one of your own accounts | 400 `SELF_BENEFICIARY` (use Transfer to move money between your own accounts) |
| **No duplicates** | Unique index `{user, accountNumber}`: the database decides, so 8 simultaneous adds create one and 7 get 409 `BENEFICIARY_EXISTS` (tested). Two different users may each save the same account |
| Belongs to the logged-in user | Every query filters by `req.user.id`; another user's id is a 404 for rename and delete; the list only ever contains your own |
| Only the nickname can change | The account number is immutable (delete and add again); a PATCH with any other field is a 400 (strict schema) |
| Bounded | At most 100 per user (a soft cap: a burst could overshoot by a few; the duplicate guarantee does not depend on it); the list endpoint is capped too |
| Names are live and masked | The holder name is looked up when you view the list and shown as "Ravi K."; `available: false` appears if the account was later closed, and **Send money** is hidden |

### API
`GET /api/beneficiaries`, `POST /api/beneficiaries { accountNumber, nickname }`, `PATCH /api/beneficiaries/:id { nickname }`, `DELETE /api/beneficiaries/:id`. Adding is rate-limited like recipient lookups (30 a minute) because it confirms that an account exists.

### Files
`models/Beneficiary.js`, `services/beneficiary.service.js`, `validators/beneficiary.validator.js`, `controllers/beneficiary.controller.js`, `routes/beneficiary.routes.js`, `pages/Beneficiaries.jsx`, `pages/Transfer.jsx` (picker), `tests/beneficiary.test.js` (9 tests).

---

## Part 2: Notifications

### The requirement, and the tension in it
1. Notifications must be created **only after the transfer commits**.
2. A notification failure must **never roll back** a completed transfer.
3. It should be **reliable** (a committed transfer should not silently go un-notified), using a **simple** mechanism with no extra infrastructure.

Writing the notification *inside* the money transaction would break (1) and (2): a notification error would undo the money. Writing it *after* the commit with a plain "fire and forget" satisfies (1) and (2) but fails (3): if the server dies between the commit and the write, the customer is never told.

### The mechanism: a post-commit outbox
1. **Mark.** The same atomic update that makes a transaction `COMPLETED` (inside the money transaction) or `FAILED` also sets `notifyPending: true`. This is one more field on a write that already happens, so it cannot fail separately from the money. It means "the customers still have to be told" and survives a crash.
2. **Notify, after the commit.** `notificationService.dispatch(txnId)` runs in the background right after the outcome is committed. It builds the notifications, inserts them, and clears the flag. It runs outside the money transaction: nothing it does can undo, delay or fail a transfer. If it throws, the error is logged and the flag stays set.
3. **Catch what was missed.** The recovery job (`npm run recover`, and every 60 s in the server) finds transactions with the flag still set for more than 15 seconds and finishes them. The sweeper also dispatches immediately when it fails an abandoned transfer.
4. **Exactly-once effect.** Every notification has a unique `dedupeKey` (for example `txn:<reference>:<user>:<kind>`). If step 2 and step 3 both run, or step 2 runs twice at once, the second insert is rejected by the unique index and treated as success. Delivery is *at-least-once*; the visible result is *exactly-once*.

No queue, broker or new service: just a flag, a unique index, and the recovery job that already existed.

### Who is told what
| Event | Recipient | Kind |
|---|---|---|
| Transfer completed | sender | `TRANSFER_COMPLETED` ("Rs. 250.00 sent ... to Ravi K. (••••9523). Reference TXN-...") |
| Money arrives | receiver | `MONEY_CREDITED` |
| Transfer failed (insufficient funds, frozen account, abandoned...) | sender only | `TRANSFER_FAILED` (with the reason and "No money was moved") |
| Bank reversal | original receiver: `MONEY_DEBITED`; original sender: `MONEY_CREDITED` | (a *refused* reversal tells nobody) |
| Own-account transfer, or closing an account (sweep) | the user, **one** notification | `TRANSFER_COMPLETED` |
| Account frozen / unfrozen | owner (wording differs if the bank did it) | `ACCOUNT_FROZEN`, `ACCOUNT_UNFROZEN` |
| Sign-in from a device not seen before | owner | `LOGIN_NEW_DEVICE` (the very first login does not alert) |
| Account locked after failed attempts | owner | `ACCOUNT_LOCKED` (one alert per lockout) |
| Password changed | owner | `PASSWORD_CHANGED` |
| An old refresh token is reused (suspected theft) | owner | `SESSION_COMPROMISED` |

Details deliberately kept out: the transfer **description** (typed by another user) is never copied into a notification; the admin's reversal reason and the bank's freeze reason are never shown; names are masked.

### Two kinds of delivery guarantee (be precise in interviews)
- **Money notifications** use the outbox above: they survive a crash.
- **Account and security alerts** (freeze, login, lockout, password change, token reuse) come from a single atomic operation and are written right after it, in the background, with one retry. If the server dies in that instant such an alert can be **lost** (at-most-once). Making them outbox-backed too would need a flag on the user and account documents; it was left out to keep the design small. They are de-duplicated with keys such as `lock:<user>:<lockUntil>` so a retry can never double-alert.

### Reading notifications (API)
`GET /api/notifications?limit=&before=&unread=` (newest first, paged by id, with `nextBefore` and `unreadCount`), `GET /api/notifications/unread-count`, `POST /api/notifications/:id/read` (idempotent), `POST /api/notifications/read-all`. Ownership is in every query; another user's id is a 404; the public shape has no user id or dedupe key. Notifications expire after 90 days (TTL index). The UI polls the unread count every 30 s while the tab is visible (plain HTTP).

### Files
`models/Notification.js`, `services/notification.service.js` (outbox, builders, reading), hooks in `transfer.service.js`, `reversal.service.js`, `account.service.js`, `auth.service.js`, `user.service.js`, `jobs/recovery.js`, `controllers/notification.controller.js`, `routes/notification.routes.js`, `pages/Notifications.jsx`, `hooks/useUnreadCount.js`, `tests/notification.test.js` (22 tests).

### What the tests prove
- Notifications appear once per event for the right people; failed and refused-reversal cases notify only whom they should; 10 duplicate requests (same idempotency key) give exactly 2 notifications.
- **After the commit:** `dispatch` is called only when the row is already `COMPLETED` or `FAILED`; a rolled-back transfer and an uncommitted unknown-result commit create no "completed" or "credited" notification.
- **Failure isolation:** with the notification store failing, the transfer still succeeds (201), money moves once, the transaction is `COMPLETED` with `notifyPending: true`; after the store recovers the job delivers each notification once; a second pass delivers nothing.
- **Crash after commit:** with `dispatch` disabled (as if the process died), recovery still notifies both people. Six concurrent deliveries of the same transaction produce exactly two notifications, and the database refuses a duplicate key.
- A real `kill -9` drill with 100 concurrent transfers (below).

### Real crash drill
100 concurrent transfers against the live server, `kill -9` mid-flight, then `npm run recover`:
| | Result |
|---|---|
| Right after the crash | 3 COMPLETED (one of them **had no notification yet**), 16 PENDING |
| After recovery | 16 abandoned transfers failed, their senders told, the missing notification delivered |
| Totals | 22 notifications = 3 completed x 2 + 16 failed x 1; nothing still owed; no transaction with the wrong number; a second recovery run changed nothing |

### Limits
- Account and security alerts are at-most-once (see above).
- Login alerts use the User-Agent as the "device"; the same browser from a new country is not flagged, and a changed browser version counts as a new device. IP addresses change too often on mobile networks to use as a key.
- In-app only (no email or SMS) and polling rather than push, by design.
- Background writes add about four small queries per finished transfer; measuring their cost under load is part of Phase 12.
- The recovery job's 15-second grace period means a notification whose immediate dispatch failed can arrive up to about a minute late.
- Frontend pages were build-checked only, not opened in a browser.

### Bugs found while building this phase
- **Duplicate lockout alerts.** Guesses already in flight when an account was locked started counting again, re-locked the account (extending the lock) and sent a second alert. Failed logins are now not counted while the account is locked (tested in the 20-simultaneous-guesses test, which first failed intermittently).
- The sweeper failed abandoned transfers but did not tell the sender until the 15-second safety net ran; it now dispatches immediately, and the recovery job waits for its background writes before finishing (otherwise the command could exit before they landed).

## How to test
`npm test` (31 new tests across `beneficiary.test.js` and `notification.test.js`). Manual: save a recipient; send money to them; open the other account: a "Money credited" notification and an unread badge appear; freeze an account and see the alert; sign in from another browser for a "New sign-in" alert. Deliberate breakages, all caught: outbox flag not set, dispatch before the money transaction, no de-duplication, any write error swallowed, receiver told about a failed transfer, description copied into a message, mark-read ignoring ownership, delete ignoring ownership, duplicate recipient not recognised, closed account accepted as a recipient.
