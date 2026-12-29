const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const cookieParser = require('cookie-parser');
const { rateLimit } = require('express-rate-limit');
const env = require('./config/env');
const originCheck = require('./middleware/originCheck');
const requestId = require('./middleware/requestId');
const notFound = require('./middleware/notFound');
const errorHandler = require('./middleware/errorHandler');
const routes = require('./routes');

// app is created separately from server.js so tests can import it without opening a port.
const app = express();

app.disable('x-powered-by');
if (env.TRUST_PROXY) app.set('trust proxy', env.TRUST_PROXY);
app.use(requestId);
app.use(helmet());
// credentials:true is needed for HTTP-only cookies; the origin is an explicit allow-list entry, never "*".
const cors = require('cors');

app.set('trust proxy', 1);

app.use(cors({
  origin: 'https://bank-transaction-system-dusky.vercel.app',
  credentials: true
}));
app.use(express.json({ limit: '10kb' })); // small limit: banking payloads are tiny
app.use(cookieParser());

// Broad safety net for the whole API. Stricter limits for login/transfers come in later phases.
// Disabled in tests so load/concurrency tests measure the engine, not the limiter.
if (env.NODE_ENV !== 'test') {
  app.use('/api', rateLimit({ windowMs: 60_000, limit: 300, standardHeaders: true, legacyHeaders: false }));
}

app.use('/api', originCheck, routes);
app.use(notFound);
app.use(errorHandler);

module.exports = app;
