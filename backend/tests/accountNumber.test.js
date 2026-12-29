const { generate, isValidAccountNumber, luhnCheckDigit } = require('../src/utils/accountNumber');

describe('account numbers', () => {
  test('generated numbers are 12 digits, never start with 0, and pass the check digit', () => {
    for (let i = 0; i < 2000; i++) {
      const n = generate();
      expect(n).toMatch(/^[1-9]\d{11}$/);
      expect(isValidAccountNumber(n)).toBe(true);
    }
  });

  test('ANY single wrong digit is detected', () => {
    const n = generate();
    for (let pos = 0; pos < n.length; pos++) {
      for (let d = 0; d <= 9; d++) {
        if (String(d) === n[pos]) continue;
        const typo = n.slice(0, pos) + d + n.slice(pos + 1);
        if (/^[1-9]/.test(typo)) expect(isValidAccountNumber(typo)).toBe(false);
      }
    }
  });

  test('rejects wrong lengths, letters, non-strings and objects', () => {
    for (const bad of ['', '123', 'abcdefghijkl', '1234567890123', null, undefined, 123456789012, { $gt: '' }]) {
      expect(isValidAccountNumber(bad)).toBe(false);
    }
  });

  test('known Luhn vector', () => expect(luhnCheckDigit('7992739871')).toBe('3'));
});
