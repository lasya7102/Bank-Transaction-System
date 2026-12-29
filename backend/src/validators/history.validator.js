const { z } = require('zod');
const { TRANSACTION_STATUS } = require('../constants');

const AMOUNT = /^\d+(\.\d{1,2})?$/;
const STATUSES = Object.values(TRANSACTION_STATUS);
// z.string() everywhere: ?status[$ne]=x or ?q[$regex]=.* arrive as objects and are rejected before any query is built.
const statusList = z.string().max(60).refine((v) => v.split(',').every((s) => STATUSES.includes(s)), 'status must be a comma-separated list of PENDING, COMPLETED, FAILED, REVERSED')
  .transform((v) => [...new Set(v.split(','))]);
const amount = z.string().regex(AMOUNT, 'amount must look like 2000 or 2000.50').max(20);

const filters = {
  direction: z.enum(['ALL', 'DEBIT', 'CREDIT']).default('ALL'),
  status: statusList.optional(),
  type: z.enum(['TRANSFER', 'REVERSAL']).optional(),
  accountId: z.string().max(40).optional(),
  from: z.string().max(40).optional(),
  to: z.string().max(40).optional(),
  minAmount: amount.optional(),
  maxAmount: amount.optional(),
  q: z.string().trim().min(1).max(64).optional(),
  sort: z.enum(['createdAt', 'amount']).default('createdAt'),
  order: z.enum(['asc', 'desc']).default('desc'),
};

exports.listQuery = z.object({
  ...filters,
  limit: z.coerce.number().int().min(1).max(100).default(20),
  cursor: z.string().max(300).optional(),
  includeTotal: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
}).strict();

exports.exportQuery = z.object(filters).strict();

exports.statementQuery = z.object({
  from: z.string().min(1).max(40),
  to: z.string().min(1).max(40),
  format: z.enum(['json', 'pdf', 'csv']).default('json'),
}).strict();
