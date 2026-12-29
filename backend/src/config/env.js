// Loads and validates environment variables ONCE, at startup.
// Failing fast on a missing secret is safer than running with an insecure default.
require('dotenv').config({ quiet: true });
const { z } = require('zod');

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(5000),
  MONGO_URI: z.string().min(1, 'MONGO_URI is required'),
  // Number of reverse proxies in front of the API. Sets how far X-Forwarded-For is trusted for client IPs.
  TRUST_PROXY: z.coerce.number().int().min(0).max(5).default(0),
  MONGO_MAX_POOL_SIZE: z.coerce.number().int().positive().default(50),
  CLIENT_ORIGIN: z.string().url().default('http://localhost:5173'),
  JWT_ACCESS_SECRET: z.string().min(32, 'JWT_ACCESS_SECRET must be at least 32 characters'),
  JWT_REFRESH_SECRET: z.string().min(32, 'JWT_REFRESH_SECRET must be at least 32 characters'),
  ACCESS_TOKEN_TTL_MINUTES: z.coerce.number().int().positive().default(15),
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().positive().default(7),
  BCRYPT_ROUNDS: z.coerce.number().int().min(4).max(15).default(12),
  MAX_FAILED_LOGINS: z.coerce.number().int().positive().default(5),
  // DEMO ONLY: funds a new account starts with (paise). Keep 0 in production; real deposits are out of scope.
  OPENING_BALANCE_PAISE: z.coerce.number().int().min(0).default(0),
  // Concurrency tuning (Phase 5). See docs/CONCURRENCY_AND_RACE_CONDITIONS.md
  TRANSFER_LOCKING: z.enum(['on', 'off']).default('on'),
  LOCK_MAX_QUEUE: z.coerce.number().int().positive().default(500),
  LOCK_WAIT_TIMEOUT_MS: z.coerce.number().int().positive().default(15000),
  TXN_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(20).default(6),
  // Idempotency and recovery (Phase 7). See docs/IDEMPOTENCY.md and docs/FAILURE_HANDLING.md
  IDEMPOTENCY_WAIT_MS: z.coerce.number().int().positive().default(10000),
  IDEMPOTENCY_STALE_MS: z.coerce.number().int().positive().default(60000),
  PENDING_STALE_MS: z.coerce.number().int().positive().default(300000),
  RECOVERY_INTERVAL_MS: z.coerce.number().int().min(0).default(60000), // 0 disables the background sweeper
  LOCK_MINUTES: z.coerce.number().int().positive().default(15),
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  const problems = parsed.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`).join('\n');
  throw new Error(`Invalid environment configuration:\n${problems}`);
}

module.exports = Object.freeze(parsed.data);
