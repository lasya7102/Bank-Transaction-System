const { z } = require('zod');

// z.string() rejects objects, so {"email":{"$gt":""}} (a NoSQL injection attempt) fails validation
// before it can reach a query. .strict() on every schema rejects unknown fields, which blocks mass
// assignment such as {"role":"ADMIN"}.
const email = z.string().trim().toLowerCase().email().max(254);
const password = z.string().min(8, 'Password must be at least 8 characters')
  .max(72, 'Password must be at most 72 characters') // bcrypt only uses the first 72 bytes
  .regex(/[A-Za-z]/, 'Password must contain a letter').regex(/\d/, 'Password must contain a digit');
const name = z.string().trim().min(2).max(80);
const phone = z.string().trim().regex(/^\+?[0-9]{7,15}$/, 'Enter a valid phone number');

module.exports = { email, password, name, phone };
