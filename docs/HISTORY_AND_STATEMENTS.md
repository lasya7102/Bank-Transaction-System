# Transaction history and statements (Phase 8)

## What it does
- **History** (`GET /api/transactions`): a user's transactions, filterable (direction, status, type, account, date range, amount range), searchable (reference, description, account number), sortable (date or amount), paged with a cursor.
- **Details** (`GET /api/transactions/:reference`): one transaction with the user's own ledger lines and timeline.
- **CSV export of the history** (`GET /api/transactions/export`): the same filters, streamed.
- **Account statements** (`GET /api/accounts/:id/statement?from=&to=&format=json|pdf|csv`): opening balance, every ledger entry with its running balance, totals and closing balance for a period, as JSON, a PDF, or a CSV.

## Why history and statements are built differently
- **History comes from the `transactions` table.** It includes attempts that failed or are pending, because a customer wants to know "did my payment go through?".
- **A statement comes from the `ledger`.** It is a record of money that actually moved, with a running balance on every row, and it must add up. It therefore shows only completed movements and refuses to print if the ledger is inconsistent (see Integrity).

## Who sees what (`visibilityBranches`)
| Viewer | Sees |
|---|---|
| Sender | Every transaction they sent, in every status (including their own FAILED and PENDING attempts), plus the reason a failure happened |
| Receiver | Only money that actually arrived: COMPLETED, or REVERSED later. Never someone's failed or pending attempt |
| Both | A REVERSAL, but only once COMPLETED. A refused or pending reversal is an internal bank action and is hidden. The admin's free-text reason is never shown to customers |
| Anyone else | Nothing; a transaction that is not theirs is a plain 404, indistinguishable from a missing one |

Ownership is part of the **query**, not a check afterwards, and scoping to an account (`accountId=`) first verifies that the account belongs to the user.

`direction` is relative to the viewer: `DEBIT` (money left one of my accounts), `CREDIT` (money arrived), or `INTERNAL` (between two of my own accounts, which appears under both the DEBIT and CREDIT filters; within one account it is a debit or a credit as appropriate).

## Pagination: a keyset cursor, not skip/limit
`nextCursor` encodes where the page ended: the sort value and the row id. The next page asks for rows *after* that position:
`field <= v AND (field < v OR _id < id)` (mirrored for ascending). The first part is a plain range the index can seek to directly; the second only trims rows that tie on the sort value, and `_id` breaks ties, so every row has exactly one position.

Why not `skip(n).limit(k)`: it makes MongoDB read and discard `n` rows, so deep pages get slower, and when new transactions arrive between page requests, rows are repeated or skipped. Keyset paging costs the same on every page and is immune to both (tested: a transfer landing between page 1 and page 2 causes no repeat and no gap).

Measured with MongoDB's own `explain` (10,000 transactions for the user plus 10,000 for other people):
| Query | Documents examined |
|---|---|
| Keyset page 1 | 21 |
| Keyset page at row 5,000 | 22 |
| Keyset page at row 9,970 | 22 |
| **Offset paging at row 9,970** (for comparison) | **9,991** |
| Money out only, one account, one-day window, status filter | 21 each |
| Sort by amount | 10,000 (all of the user's own rows; no amount index; none of other people's) |

(The 21 is a page of 20 plus one row to learn whether another page exists.) These are query-plan statistics from a sandbox, not a load test.

The cursor is client-controlled input and is validated like any other: it must decode, carry the same sort and order as the request, and have a correctly typed value and a 24-hex id. A forged cursor (including `{"$ne": ...}` payloads) is a 400. It is not signed: it only marks a position and the user filter always applies.

## Filters and search
- `status` (comma list), `type`, `direction`, `accountId`, `minAmount`/`maxAmount` (rupees, exact to the paisa; compared as integer paise).
- **Dates are India time.** `from=2026-03-31` means 00:00 IST on 31 March; `to=2026-03-31` includes the whole day (up to but excluding 00:00 IST on 1 April). Full date-times must carry a zone (`2026-03-31T18:30:00Z`); a date-time without a zone is rejected as ambiguous. India has no daylight saving, so a fixed +05:30 offset is exact. Impossible dates (`2026-02-31`) are rejected.
- **Search** (`q`, at most 64 characters): a `TXN-` prefix is matched against the reference (anchored prefix); otherwise the text is matched as a case-insensitive substring of the description; 4 to 12 digits also match account-number prefixes. The text is **escaped**, so `.*`, `(` or `a+b` are searched literally and can never be a regular expression (tested, including that unescaped input would break the tests).
- Every query parameter is validated with a strict schema, so `?status[$ne]=COMPLETED` (an object) is a 400 before any query is built.

## Statements
- Period: `from` and `to` required, at most 366 days, and at most 5,000 entries (otherwise 422 `STATEMENT_TOO_LARGE`, asking for a shorter period).
- **Opening balance** = `balanceAfter` of the last entry before the period; if there is none, the balance the account was created with. **Closing balance** = opening + credits - debits.
- **One snapshot.** Counts, totals, the opening balance and the rows are read inside a single snapshot transaction, so a statement requested while transfers commit never mixes two moments (tested with 12 statements during a 60-transfer storm: every one adds up and has gap-free sequence numbers).
- **Integrity check.** Before any byte is sent, the service verifies that opening + credits - debits equals the running balance on the last entry. If the ledger has been tampered with, no statement is produced (500 `STATEMENT_INTEGRITY`, a JSON error, no file starts downloading). Tested for JSON, CSV and PDF.
- **PDF** (`utils/statementPdf.js`, PDFKit): header, account block, summary band, a table with date, reference, details, debit, credit and balance, repeated column headings on every page, an opening row and closing row with totals, and "Page n of N" on every page. Entries are streamed from the database cursor, not loaded as an array. The rupee sign is not in the PDF's built-in fonts, so money is written `Rs. 1,23,456.50` with Indian digit grouping (integer arithmetic only). Characters outside Latin-1 (for example Devanagari in a description) print as `?` rather than as corrupted boxes; embedding a Unicode font would lift that limit.
- **CSV**: a UTF-8 byte-order mark (so Excel reads non-ASCII text), an opening-balance row, one row per entry with separate Debit and Credit columns, and a closing row. Amounts are exact decimals built from integer paise.

## Security of the exports
- **Formula injection.** A description is typed by another user. A cell beginning `=`, `+`, `-`, `@`, tab or carriage return is run as a formula by Excel and Google Sheets, so `=HYPERLINK(...)` could attack whoever opens the file. `utils/csv.js` prefixes such cells with an apostrophe so they are treated as text, then applies standard quoting for commas, quotes and line breaks. Tested with six hostile descriptions, and the breakage (sanitiser removed) is caught.
- Responses are `Cache-Control: no-store`, are attachments, and are served only to the authenticated owner. Statement and export endpoints are rate-limited per user (10 a minute).
- Exports validate everything **before** the first byte is sent, so refusals (too large, not your account, bad dates) are normal JSON errors. A failure *after* streaming starts cannot change the status code; the connection is closed so the client sees an incomplete download rather than a silently truncated file.

## Files
| Concern | File |
|---|---|
| History queries, visibility, cursor, search, CSV | `services/history.service.js` |
| Statements (snapshot, integrity), JSON and CSV | `services/statement.service.js` |
| PDF layout | `utils/statementPdf.js` |
| IST dates, CSV-safe cells, Indian digit grouping | `utils/dates.js`, `utils/csv.js`, `utils/money.js` |
| Validation | `validators/history.validator.js` |
| HTTP | `controllers/history.controller.js`, `routes/transaction.routes.js`, `routes/account.routes.js` |
| Limits | `config/limits.js` |
| UI | `pages/Transactions.jsx`, `TransactionDetail.jsx`, `Statement.jsx` |
| Tests | `tests/history.test.js` (22), `tests/statement.test.js` (12) |

## Limits (be honest in interviews)
- Search by description and account number scans **the user's own rows** (bounded by one person's history), not the whole table; there is no text index. A user with millions of transactions would need one.
- Sorting by amount reads all of the user's rows and sorts them (`allowDiskUse`); date sorting is index-served. `includeTotal` counts every matching row and is therefore optional and requested only for the first page.
- The statement opening balance for a period that begins before the account existed is the account's starting balance (no synthetic "opening deposit" row).
- A statement is capped at 5,000 entries and 366 days; the history CSV at 20,000 rows. These are policy limits in `config/limits.js`.
- PDF layout was checked by rendering pages to images and reading them with `pdftotext`; it has not been tested in every PDF viewer. The PDF content test needs `pdftotext` (poppler) and is skipped when it is missing.
- Not built: scheduled or emailed statements, a rupee-sign font, per-category analytics (Phase 10 builds dashboard analytics from the same data).

## How to test
`npm test` (34 new tests). Manual: make several transfers, open **Transactions**, try each filter and the search box, page forward and back, then **Export CSV**; open **Accounts -> Statement**, choose a period, download the PDF and CSV. Deliberate breakages, all caught: receivers seeing failed transfers, refused reversals shown to customers, keyset paging ignoring ties, search text used as a regular expression, CSV sanitiser removed, statement integrity check removed, dates cut at UTC midnight, opening balance ignoring earlier entries, cursor contents trusted, filtering by another user's account.
