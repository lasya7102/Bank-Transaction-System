// validate(schema) parses req.body and REPLACES it with the parsed result,
// so controllers only ever see whitelisted, trimmed, typed fields.
module.exports = (schema) => (req, res, next) => {
  req.body = schema.parse(req.body ?? {}); // a ZodError is turned into a 400 by errorHandler
  next();
};
