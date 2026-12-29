// Minimal logger. Silent in tests. Never log passwords, tokens or full request bodies.
const env = require('../config/env');

const enabled = env.NODE_ENV !== 'test';
const log = (level, msg, meta) => {
  if (!enabled) return;
  const line = { time: new Date().toISOString(), level, msg, ...(meta || {}) };
  (level === 'error' ? console.error : console.log)(JSON.stringify(line));
};

module.exports = {
  info: (m, meta) => log('info', m, meta),
  warn: (m, meta) => log('warn', m, meta),
  error: (m, meta) => log('error', m, meta),
};
