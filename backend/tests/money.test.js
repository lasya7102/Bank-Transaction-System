const { rupeesToPaise, paiseToRupees } = require('../src/utils/money');

describe('money utils (integer paise)', () => {
  test.each([['2000', 200000], ['2000.5', 200050], ['2000.50', 200050], ['0.01', 1], ['0.1', 10]])(
    'rupeesToPaise(%s) = %i', (input, expected) => expect(rupeesToPaise(input)).toBe(expected)
  );

  test('avoids the classic float bug (0.1 + 0.2)', () => {
    expect(rupeesToPaise('0.1') + rupeesToPaise('0.2')).toBe(rupeesToPaise('0.3'));
  });

  test.each(['', 'abc', '-5', '1.234', '1e3', '1,000', '0x10'])('rejects invalid amount %p', (bad) => {
    expect(() => rupeesToPaise(bad)).toThrow('Amount');
  });

  test('rejects amounts beyond safe integer range', () => {
    expect(() => rupeesToPaise('99999999999999999999')).toThrow('too large');
  });

  test('paiseToRupees formats exactly', () => {
    expect(paiseToRupees(200050)).toBe('2000.50');
    expect(paiseToRupees(5)).toBe('0.05');
    expect(paiseToRupees(-150)).toBe('-1.50');
  });
});
