const { z } = require('zod');
const { ACCOUNT_TYPES, MAX_ACCOUNT_NICKNAME } = require('../constants');

const nickname = z.string().trim().min(1).max(MAX_ACCOUNT_NICKNAME);
// .strict(): a body containing balance, user, status, accountNumber... is rejected, not ignored.
exports.create = z.object({ type: z.enum(Object.values(ACCOUNT_TYPES)), nickname: nickname.optional() }).strict();
exports.update = z.object({ nickname }).strict();
exports.statusAction = z.object({ reason: z.string().trim().max(200).optional() }).strict();
