const { z } = require('zod');
const { ENTRY_TYPES } = require('../constants');

exports.ledgerQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).optional(),
  beforeSeq: z.coerce.number().int().min(1).optional(),
  type: z.enum(Object.values(ENTRY_TYPES)).optional(),
}).strict();
exports.runReconciliation = z.object({ deep: z.boolean().optional() }).strict();
