const { assertTransition, canTransition } = require('../src/utils/transactionState');
const maskName = require('../src/utils/maskName');

describe('transaction state machine', () => {
  test.each([['PENDING', 'COMPLETED'], ['PENDING', 'FAILED'], ['COMPLETED', 'REVERSED']])('%s -> %s is allowed', (a, b) => {
    expect(canTransition(a, b)).toBe(true);
    expect(() => assertTransition(a, b)).not.toThrow();
  });
  test.each([
    ['COMPLETED', 'PENDING'], ['COMPLETED', 'FAILED'], ['FAILED', 'COMPLETED'], ['FAILED', 'PENDING'], ['FAILED', 'REVERSED'],
    ['REVERSED', 'COMPLETED'], ['REVERSED', 'PENDING'], ['PENDING', 'REVERSED'], ['PENDING', 'PENDING'], ['COMPLETED', 'COMPLETED'], ['NOPE', 'COMPLETED'],
  ])('%s -> %s is rejected', (a, b) => {
    expect(canTransition(a, b)).toBe(false);
    expect(() => assertTransition(a, b)).toThrow('Invalid transaction state transition');
  });
});

test('recipient names are masked', () => {
  expect(maskName('Asha Rao')).toBe('Asha R.');
  expect(maskName('  Ravi   Kumar Singh ')).toBe('Ravi S.');
  expect(maskName('Madonna')).toBe('M******');
  expect(maskName('')).toBe('');
});
