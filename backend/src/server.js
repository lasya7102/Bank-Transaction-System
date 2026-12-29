const app = require('./app');
const env = require('./config/env');
const { connectDB, disconnectDB } = require('./config/db');
const logger = require('./utils/logger');
const recovery = require('./jobs/recovery');

async function start() {
  await connectDB();
  const server = app.listen(env.PORT, () => logger.info(`Ledger Bank API listening on :${env.PORT}`));

  const stopRecovery = recovery.start(env.RECOVERY_INTERVAL_MS); // background sweeper for abandoned PENDING work (0 = off)

  // Graceful shutdown: stop taking requests, let in-flight ones (and their DB transactions) finish.
  const shutdown = (signal) => {
    logger.info(`${signal} received, shutting down`);
    stopRecovery();
    server.close(async () => {
      await disconnectDB();
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10_000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

start().catch((err) => {
  logger.error('Failed to start', { message: err.message });
  process.exit(1);
});
