const { z } = require('zod');
const { MAX_DESCRIPTION } = require('../constants');

// amount is a STRING of rupees ("2000.50"), never a JSON number: floats such as 0.1+0.2 cannot sneak in.
// The server converts it to integer paise with utils/money.js (which re-validates the format).
exports.transfer = z.object({
  fromAccountId: z.string().min(1).max(40),
  toAccountNumber: z.string().min(1).max(20),
  amount: z.string().min(1).max(20),
  description: z.string().trim().max(MAX_DESCRIPTION).optional(),
}).strict();

exports.closeAndSweep = z.object({ destinationAccountId: z.string().min(1).max(40) }).strict();

exports.reverse = z.object({ reason: z.string().trim().min(3).max(200) }).strict();
