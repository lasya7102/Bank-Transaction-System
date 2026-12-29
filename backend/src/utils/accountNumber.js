const crypto = require('crypto');

// 12 digits: 11 random digits (first one non-zero) + 1 Luhn check digit.
// The check digit catches typos (any single wrong digit, most swapped neighbours) BEFORE we hit the
// database, which matters when people type recipient numbers for transfers. It is not a security feature.
function luhnCheckDigit(payload) {
  let sum = 0;
  for (let i = 0; i < payload.length; i++) {
    let d = Number(payload[payload.length - 1 - i]);
    if (i % 2 === 0) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
  }
  return String((10 - (sum % 10)) % 10);
}

function isValidAccountNumber(value) {
  return typeof value === 'string' && /^[1-9]\d{11}$/.test(value) && luhnCheckDigit(value.slice(0, -1)) === value.slice(-1);
}

function generate() {
  let payload = String(crypto.randomInt(1, 10));
  for (let i = 0; i < 10; i++) payload += String(crypto.randomInt(0, 10));
  return payload + luhnCheckDigit(payload);
}

module.exports = { generate, isValidAccountNumber, luhnCheckDigit };
