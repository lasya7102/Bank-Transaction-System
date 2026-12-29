// Usage: ADMIN_EMAIL=a@b.com ADMIN_PASSWORD='Str0ngPass1' node scripts/createAdmin.js
// Admins are never created through the public API (registration always creates a USER).
const bcrypt = require('bcrypt');
const env = require('../src/config/env');
const { connectDB, disconnectDB } = require('../src/config/db');
const User = require('../src/models/User');

(async () => {
  const { ADMIN_EMAIL: email, ADMIN_PASSWORD: password } = process.env;
  if (!email || !password || password.length < 8) throw new Error('Set ADMIN_EMAIL and ADMIN_PASSWORD (min 8 chars)');
  await connectDB();
  const passwordHash = await bcrypt.hash(password, env.BCRYPT_ROUNDS);
  const user = await User.findOneAndUpdate(
    { email: email.toLowerCase().trim() },
    { $set: { role: 'ADMIN' }, $setOnInsert: { name: 'Administrator', passwordHash } },
    { upsert: true, new: true });
  console.log(`Admin ready: ${user.email}`);
  await disconnectDB();
})().catch((e) => { console.error(e.message); process.exit(1); });
