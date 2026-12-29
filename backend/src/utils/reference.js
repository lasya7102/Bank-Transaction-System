const crypto = require('crypto');
// "TXN-" + 16 hex chars (64 random bits). Unguessable, so references cannot be enumerated.
// The unique index on `reference` is the real guarantee; the service retries on the rare collision.
module.exports = { generateReference: () => `TXN-${crypto.randomBytes(8).toString('hex').toUpperCase()}` };
