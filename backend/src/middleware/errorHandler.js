const { ZodError } = require('zod');
const AppError = require('../utils/AppError');
const logger = require('../utils/logger');

// The ONE place where errors become HTTP responses. Every error has the same shape:
// { success:false, error:{ code, message, details?, requestId } }
// eslint-disable-next-line no-unused-vars
module.exports = (err, req, res, next) => {
  // A download that fails halfway: the status and part of the file are already sent, so we cannot send JSON. Closing the
  // connection makes the client see an aborted (incomplete) download instead of a silently truncated file.
  if (res.headersSent) {
    logger.error('Error after the response started', { requestId: req.id, message: err.message });
    return res.destroy();
  }
  let error = err;

  if (err instanceof ZodError) {
    const details = err.issues.map((i) => ({ field: i.path.join('.'), message: i.message }));
    error = AppError.badRequest('Validation failed', details);
    error.code = 'VALIDATION_ERROR';
  } else if (err.type === 'entity.parse.failed') {
    error = AppError.badRequest('Malformed JSON body');
  } else if (err.type === 'entity.too.large') {
    error = new AppError('Request body too large', 413, 'PAYLOAD_TOO_LARGE');
  }

  if (!error.isOperational) {
    // A bug or infrastructure failure: log everything, tell the client nothing.
    logger.error('Unhandled error', { requestId: req.id, message: err.message, stack: err.stack });
    error = new AppError('Something went wrong on our side', 500, 'INTERNAL_ERROR');
  }

  if (error.retryAfter) res.set('Retry-After', String(error.retryAfter)); // tells clients/proxies when a 503 is worth retrying
  res.status(error.statusCode).json({
    success: false,
    error: { code: error.code, message: error.message, details: error.details, requestId: req.id },
  });
};
