const { z } = require('zod');
const { MAX_ACCOUNT_NICKNAME } = require('../constants');

const nickname = z.string().trim().min(1, 'Give this recipient a name').max(MAX_ACCOUNT_NICKNAME);
// .strict(): a body that tries to set user, id or (on update) accountNumber is rejected, not ignored.
exports.add = z.object({ accountNumber: z.string().trim().regex(/^\d{12}$/, 'Enter the 12-digit account number'), nickname }).strict();
exports.update = z.object({ nickname }).strict();
