# Deployment (Atlas, Render, Vercel)
Prepared but **not tried on the real services**.

1. **Atlas:** create a cluster (a replica set, so transactions work) and a database user with access to this database only. Allow Render's outbound addresses; `0.0.0.0/0` is simpler but relies on the password alone.
2. **Render:** create a Blueprint from `render.yaml`. Set `MONGO_URI` (include the database name) and `CLIENT_ORIGIN` (your Vercel URL).
3. **Indexes:** once, run `npm run sync-indexes` against the Atlas URI. Unique indexes protect against duplicates, so check this.
4. **Vercel:** put your Render URL in `frontend/vercel.json`, set the root directory to `frontend`, and deploy.

## Why the rewrite
The browser only talks to the Vercel address, and Vercel forwards `/api`. Cookies stay first-party, so `SameSite` can remain `lax`/`strict`.

## Check after deploying
- `/api/health/ready` returns green.
- Register, log in, reload, transfer, log out.
- Sign-in history shows your own IP. If not, adjust `TRUST_PROXY`.

## Limits
- Free Render services sleep when idle: the first request is slow and the recovery job does not run while asleep.
- `TRUST_PROXY=2` assumes traffic arrives through Vercel. Someone calling the Render URL directly can fake their IP, which weakens IP rate limits and audit IPs.
- `OPENING_BALANCE_PAISE` gives demo money. This is not a real bank; do not enter real data.
- Node 20.19 or newer is required (Mongoose 9).
- Backups: check what your Atlas tier includes, or use `mongodump`, and test a restore.

## Database permissions (guidance, not tested)
Give the app a user limited to its own database, never an admin user. Stronger: a custom role with only `find` and `insert` on `ledgerentries` and `auditlogs`, and read/write elsewhere. The app creates indexes and validators at startup, so run that setup with a more privileged user first and test the restricted role before relying on it.
