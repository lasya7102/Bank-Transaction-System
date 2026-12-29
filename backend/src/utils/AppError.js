// An error we THROW ON PURPOSE (bad input, forbidden, insufficient funds...).
// The error handler sends its message to the client. Any other error is a bug,
// and its details are hidden from the client.
class AppError extends Error {
  constructor(message, statusCode = 400, code = 'BAD_REQUEST', details) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
    this.isOperational = true;
    Error.captureStackTrace?.(this, this.constructor);
  }

  static badRequest(msg, details) { return new AppError(msg, 400, 'BAD_REQUEST', details); }
  static unauthorized(msg = 'Authentication required') { return new AppError(msg, 401, 'UNAUTHORIZED'); }
  static forbidden(msg = 'You do not have access to this resource') { return new AppError(msg, 403, 'FORBIDDEN'); }
  static notFound(msg = 'Resource not found') { return new AppError(msg, 404, 'NOT_FOUND'); }
  static conflict(msg, code = 'CONFLICT') { return new AppError(msg, 409, code); }
}

module.exports = AppError;
