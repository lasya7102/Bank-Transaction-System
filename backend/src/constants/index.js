// Central place for fixed values, so no "magic strings" are scattered in the code.
// Later phases add more (transaction statuses, entry types...).
const ROLES = Object.freeze({ USER: 'USER', ADMIN: 'ADMIN' });
const ACCOUNT_STATUS = Object.freeze({ ACTIVE: 'ACTIVE', FROZEN: 'FROZEN', CLOSED: 'CLOSED' });
const CURRENCY = 'INR';

module.exports = { ROLES, ACCOUNT_STATUS, CURRENCY };

const COOKIES = Object.freeze({ ACCESS: 'lb_access', REFRESH: 'lb_refresh' });
module.exports.COOKIES = COOKIES;

const ACCOUNT_TYPES = Object.freeze({ SAVINGS: 'SAVINGS', CURRENT: 'CURRENT' });
// Minimum balance an account must KEEP after any debit (paise). Copied onto the account at creation,
// so a later policy change never silently alters existing accounts.
const MINIMUM_BALANCE_PAISE = Object.freeze({ SAVINGS: 10000, CURRENT: 0 }); // Rs 100 / Rs 0
const MAX_ACCOUNT_NICKNAME = 40;
module.exports.ACCOUNT_TYPES = ACCOUNT_TYPES;
module.exports.MINIMUM_BALANCE_PAISE = MINIMUM_BALANCE_PAISE;
module.exports.MAX_ACCOUNT_NICKNAME = MAX_ACCOUNT_NICKNAME;

const TRANSACTION_STATUS = Object.freeze({ PENDING: 'PENDING', COMPLETED: 'COMPLETED', FAILED: 'FAILED', REVERSED: 'REVERSED' });
// The ONLY legal moves. Anything else is a bug and throws (utils/transactionState.js).
const TRANSACTION_TRANSITIONS = Object.freeze({
  PENDING: ['COMPLETED', 'FAILED'],
  COMPLETED: ['REVERSED'],
  FAILED: [],
  REVERSED: [],
});
const TRANSACTION_PURPOSE = Object.freeze({ STANDARD: 'STANDARD', CLOSE_SWEEP: 'CLOSE_SWEEP' });
const MAX_TRANSFER_PAISE = 10_000_000; // Rs 1,00,000 per transfer (bank policy, not a technical limit)
const MAX_DESCRIPTION = 140;
module.exports.TRANSACTION_STATUS = TRANSACTION_STATUS;
module.exports.TRANSACTION_TRANSITIONS = TRANSACTION_TRANSITIONS;
module.exports.TRANSACTION_PURPOSE = TRANSACTION_PURPOSE;
module.exports.MAX_TRANSFER_PAISE = MAX_TRANSFER_PAISE;
module.exports.MAX_DESCRIPTION = MAX_DESCRIPTION;

const ENTRY_TYPES = Object.freeze({ DEBIT: 'DEBIT', CREDIT: 'CREDIT' });
module.exports.ENTRY_TYPES = ENTRY_TYPES;

// Needed to rebuild the ORIGINAL error response of a failed transaction when a client retries with the same key.
const FAILURE_HTTP_STATUS = Object.freeze({
  INSUFFICIENT_FUNDS: 422, REVERSAL_INSUFFICIENT_FUNDS: 409, ACCOUNT_FROZEN: 409, ACCOUNT_CLOSED: 409, RECIPIENT_UNAVAILABLE: 409,
  BALANCE_CHANGED: 409, ACCOUNT_NOT_ACTIVE: 409, TRANSACTION_NOT_PENDING: 409, ABANDONED: 409, ALREADY_REVERSED: 409,
  CONTENTION: 503, BUSY: 503, INTERNAL_ERROR: 500,
});
const IDEMPOTENCY_STATUS = Object.freeze({ PROCESSING: 'PROCESSING', COMPLETED: 'COMPLETED', UNCERTAIN: 'UNCERTAIN' });
module.exports.FAILURE_HTTP_STATUS = FAILURE_HTTP_STATUS;
module.exports.IDEMPOTENCY_STATUS = IDEMPOTENCY_STATUS;

const NOTIFICATION_KINDS = Object.freeze({
  TRANSFER_COMPLETED: 'TRANSFER_COMPLETED', // you sent money (or closed an account and moved the balance)
  TRANSFER_FAILED: 'TRANSFER_FAILED',       // a transfer you started did not complete; no money moved
  MONEY_CREDITED: 'MONEY_CREDITED',         // money arrived in your account
  MONEY_DEBITED: 'MONEY_DEBITED',           // money left your account because of someone else's action (a bank reversal)
  ACCOUNT_FROZEN: 'ACCOUNT_FROZEN', ACCOUNT_UNFROZEN: 'ACCOUNT_UNFROZEN',
  LOGIN_NEW_DEVICE: 'LOGIN_NEW_DEVICE', ACCOUNT_LOCKED: 'ACCOUNT_LOCKED', PASSWORD_CHANGED: 'PASSWORD_CHANGED', SESSION_COMPROMISED: 'SESSION_COMPROMISED',
});
const MAX_BENEFICIARIES = 100;
module.exports.NOTIFICATION_KINDS = NOTIFICATION_KINDS;
module.exports.MAX_BENEFICIARIES = MAX_BENEFICIARIES;
