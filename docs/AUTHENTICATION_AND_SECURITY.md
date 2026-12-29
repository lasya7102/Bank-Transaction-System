# Authentication and security (Phase 2)

## What it does
Registration, login, logout, token refresh with rotation, session management, login history, account lockout, rate limiting, profile update, password change, and role-based access control.

## Files
| Concern | File |
|---|---|
| Business logic | `services/auth.service.js`, `services/user.service.js` |
| HTTP layer | `controllers/auth.controller.js`, `controllers/user.controller.js`, `routes/auth.routes.js`, `routes/user.routes.js`, `routes/admin.routes.js` |
| Identity check | `middleware/authenticate.js`, `middleware/requireRole.js` |
| Input validation | `validators/common.js`, `validators/auth.validator.js`, `middleware/validate.js` |
| Rate limiting | `middleware/rateLimiters.js` |
| Tokens and cookies | `utils/tokens.js`, `utils/cookies.js` |
| Data | `models/User.js`, `Session.js`, `LoginHistory.js` |
| Tests | `tests/auth.test.js`, `tests/rateLimit.test.js` |

## APIs
| Method and path | Auth | Purpose |
|---|---|---|
| POST `/api/auth/register` | none | Create a USER, start a session |
| POST `/api/auth/login` | none | Start a session |
| POST `/api/auth/refresh` | refresh cookie | Rotate the refresh token, issue a new access token |
| POST `/api/auth/logout` | refresh cookie | Revoke the session, clear cookies |
| GET/PATCH `/api/users/me` | session | Read / update own profile (`name`, `phone` only) |
| POST `/api/users/me/change-password` | session | Change password, sign out other devices |
| GET `/api/users/me/sessions` | session | List own active sessions |
| DELETE `/api/users/me/sessions/:id` | session | Revoke one of own sessions |
| GET `/api/users/me/login-history` | session | Last 20 attempts on own account |
| GET `/api/admin/ping` | session + ADMIN | Placeholder so RBAC is testable; real admin APIs come in Phase 10 |

## The token design
Two tokens, two secrets, two lifetimes, both in **HTTP-only cookies** (JavaScript cannot read them, which removes the usual XSS token-theft path).
- **Access token**: JWT, 15 minutes, cookie `lb_access`, path `/api`. Contains `sub` (user id), `role`, `sid` (session id).
- **Refresh token**: JWT, 7 days, cookie `lb_refresh`, path `/api/auth`, `SameSite=Strict`. It is only ever sent to the auth endpoints. Only its SHA-256 hash is stored.
- Algorithms are pinned to HS256, so a token with `alg: none` is rejected.

### What `authenticate` checks on every request
1. Signature and expiry of the access token.
2. The session `sid` exists, belongs to that user, is not revoked and not expired.
3. The user still exists. Their **role is read from the database**, not from the token, so a demotion takes effect immediately.

### Refresh rotation and reuse detection (`auth.service.refresh`)
Every refresh swaps the stored hash for the hash of a brand new token, using **one atomic conditional update**: "set the new hash where the session's current hash equals the hash of the token I was given". If that matches nothing, an already-used token is being replayed. The session is revoked (`TOKEN_REUSE`), so a thief and the real user are both forced to log in again.
This is the same pattern Phase 5 uses for balances: the check and the change are one database operation, so two simultaneous requests cannot both win. Test: 10 simultaneous refreshes with one token produce exactly one success.

## Threats and how each is handled
| Threat | Defence | Test |
|---|---|---|
| Password database leak | bcrypt (cost 12, 4 in tests), per-user salt | stored hash starts with `$2` |
| Token theft from the browser | HTTP-only cookies, short access token | cookie flags test |
| Stolen refresh token | Rotation + reuse detection | replay test |
| Brute-force guessing | Lock after 5 failures for 15 min, plus per-IP rate limit | lockout test, 429 test |
| Parallel guessing to dodge the counter | Atomic `$inc` | 20 parallel failures test |
| User enumeration | Same error and same bcrypt work for unknown email and wrong password | enumeration test |
| NoSQL injection (`{"$gt":""}`) | Zod `z.string()` rejects objects | injection test |
| Mass assignment (`"role":"ADMIN"`) | `.strict()` schemas, role never copied from input | register + profile tests |
| Duplicate accounts via race | Unique index, `E11000` mapped to 409 | 8 simultaneous sign-ups |
| Accessing another user's data | Identity only from the token; ownership inside the query filter | cross-user session revoke gives 404 |
| Privilege escalation | `requireRole`, role read from DB | RBAC test incl. demotion |
| Leaking secrets | `select:false`, `toPublic()`, no tokens in bodies | response contains no hash/token |
| Forged JWT | Separate secrets, pinned algorithm | forged-token test |

## Honest limitations
- **CSRF**: protection relies on `SameSite` cookies (Lax for access, Strict for refresh) plus JSON-only bodies and a CORS allow-list. There is no CSRF token. This is adequate for same-site deployments; Phase 12 reviews it again.
- **Strict reuse detection** logs the user out if two tabs refresh with the same token at the same instant. The frontend avoids this with a single-flight refresh, and security is preferred over convenience.
- **Lockout can be abused** to lock someone else's account for 15 minutes. That is the accepted trade-off of lockout; per-IP rate limits reduce it.
- **Lock messages reveal that an account exists** (HTTP 423). Wrong-password and unknown-email responses are identical.
- **`trust proxy` is not configured.** Behind a reverse proxy `req.ip` would be the proxy's address and rate limits would be shared. It must be set when deploying.
- Not built yet: email verification, password reset, login-alert notifications (Phase 9), audit log for admin actions (Phase 10).
- Cost: each authenticated request does two small indexed reads. Measured in Phase 12, not assumed.

## How to test
`npm test` (22 auth tests). Manual: register at `/register`, open "Profile and security", log in from a second browser, revoke that session from the first, and confirm the second browser is signed out on its next action. Create an admin with `ADMIN_EMAIL=... ADMIN_PASSWORD=... npm run create-admin`.

## CSRF update
Besides `SameSite` cookies, `middleware/originCheck.js` refuses any write whose `Origin` header differs from `CLIENT_ORIGIN`. There is still no CSRF token. In production `CLIENT_ORIGIN` must be the exact frontend origin, or every write returns 403.
