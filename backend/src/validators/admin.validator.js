const { z } = require('zod');

const paging = { page: z.coerce.number().int().min(1).max(10000).default(1), limit: z.coerce.number().int().min(1).max(100).default(20) };
exports.listQuery = z.strictObject(paging);
exports.userQuery = z.strictObject({ ...paging, search: z.string().trim().max(80).optional() });
exports.statusBody = z.strictObject({ reason: z.string().trim().min(5).max(200) });
exports.accountQuery = z.strictObject({ ...paging, status: z.enum(['ACTIVE', 'FROZEN', 'CLOSED']).optional(), accountNumber: z.string().regex(/^\d{12}$/).optional() });
exports.txnQuery = z.strictObject({ ...paging, status: z.enum(['PENDING', 'COMPLETED', 'FAILED', 'REVERSED']).optional(), reference: z.string().max(40).optional() });
