const { z } = require('zod');

exports.listQuery = z.object({
  limit: z.coerce.number().int().min(1).max(50).default(20),
  before: z.string().regex(/^[0-9a-f]{24}$/i, 'before must be a notification id').optional(),
  unread: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
}).strict();
