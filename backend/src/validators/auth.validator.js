const { z } = require('zod');
const { email, password, name, phone } = require('./common');

exports.register = z.object({ name, email, password, phone: phone.optional() }).strict();
// Login does not apply the password policy: an old password must still be accepted or rejected, not "invalid".
exports.login = z.object({ email, password: z.string().min(1).max(72) }).strict();
exports.updateProfile = z.object({ name: name.optional(), phone: phone.nullable().optional() }).strict()
  .refine((v) => Object.keys(v).length > 0, { message: 'Provide at least one field to update' });
exports.changePassword = z.object({ currentPassword: z.string().min(1).max(72), newPassword: password }).strict()
  .refine((v) => v.currentPassword !== v.newPassword, { message: 'New password must differ from the current one', path: ['newPassword'] });
