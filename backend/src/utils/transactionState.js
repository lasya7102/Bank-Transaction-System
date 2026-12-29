const { TRANSACTION_TRANSITIONS } = require('../constants');

// Guard used wherever a transaction's status changes.
function assertTransition(from, to) {
  if (!TRANSACTION_TRANSITIONS[from]?.includes(to)) {
    throw new Error(`Invalid transaction state transition: ${from} -> ${to}`);
  }
}
const canTransition = (from, to) => !!TRANSACTION_TRANSITIONS[from]?.includes(to);

module.exports = { assertTransition, canTransition };
