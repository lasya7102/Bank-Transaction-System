const { isDeepStrictEqual } = require('util');
const mongoose = require('mongoose');

// DEFENCE IN DEPTH: even if a future bug (or someone using mongosh) writes a bad balance,
// MongoDB itself refuses a negative or fractional balance. Application-level checks are the first
// line; this is the last line.
const accountValidator = {
  $jsonSchema: {
    bsonType: 'object',
    properties: {
      balance: { bsonType: 'number', minimum: 0, multipleOf: 1, description: 'whole paise, never negative' },
    },
  },
};

// Ledger entries: even a raw insert must be a well-formed whole-paise DEBIT or CREDIT.
const ledgerValidator = {
  $jsonSchema: {
    bsonType: 'object',
    required: ['transaction', 'account', 'entryType', 'amount', 'seq', 'balanceAfter'],
    properties: {
      entryType: { enum: ['DEBIT', 'CREDIT'] },
      amount: { bsonType: 'number', minimum: 1, multipleOf: 1 },
      seq: { bsonType: 'number', minimum: 1, multipleOf: 1 },
      balanceAfter: { bsonType: 'number', minimum: 0, multipleOf: 1 },
    },
  },
};

async function ensureValidator(name, validator) {
  const db = mongoose.connection.db;
  const options = { validator, validationLevel: 'strict', validationAction: 'error' };

  // Only touch the collection when its validator is missing or different. `collMod` needs an EXCLUSIVE lock, which
  // waits behind any open transaction, including one orphaned by a crashed server (MongoDB aborts those only after
  // about 60 s). Skipping it when nothing changed keeps a restart after a crash from hanging at startup.
  const [existing] = await db.listCollections({ name }).toArray();
  if (existing && isDeepStrictEqual(existing.options?.validator, validator)
      && existing.options?.validationLevel === 'strict' && existing.options?.validationAction === 'error') return;

  try {
    await db.command({ collMod: name, ...options });
  } catch (err) {
    if (err.codeName !== 'NamespaceNotFound') throw err;
    try { await db.createCollection(name, options); }
    catch (e) { if (e.codeName !== 'NamespaceExists') throw e; await db.command({ collMod: name, ...options }); } // another process created it first
  }
}

const ensureAccountValidator = () => ensureValidator('accounts', accountValidator);
const ensureLedgerValidator = () => ensureValidator('ledgerentries', ledgerValidator);

module.exports = { ensureAccountValidator, ensureLedgerValidator, accountValidator, ledgerValidator };
