const config = require('./config');
const { connectDb } = require('./config/db');
const { connectRedis, disconnectRedis } = require('./config/redis');
const orderJobsWorker = require('./workers/order-jobs.worker');
const app = require('./app');

async function main() {
  await connectDb();
  await connectRedis();
  orderJobsWorker.start();
  const server = app.listen(config.port, () => {
    console.log(`QuickBasket API listening on http://localhost:${config.port}`);
  });

  const shutdown = async () => {
    orderJobsWorker.stop();
    server.close(async () => {
      await disconnectRedis();
      process.exit(0);
    });
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch((err) => {
  console.error('Failed to start', err);
  process.exit(1);
});
