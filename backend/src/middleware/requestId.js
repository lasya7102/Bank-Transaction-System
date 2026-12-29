const crypto = require('crypto');

// Gives every request an id so a failure in the logs can be matched to a client report.
module.exports = (req, res, next) => {
  req.id = crypto.randomUUID();
  res.setHeader('X-Request-Id', req.id);
  next();
};
