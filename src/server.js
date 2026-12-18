const config = require('./config');
const { connectDb } = require('./config/db');
const { connectRedis } = require('./config/redis');
const app = require('./app');

async function main() {
  await connectDb();
  await connectRedis();
  app.listen(config.port, () => {
    console.log(`QuickBasket API listening on http://localhost:${config.port}`);
  });
}

main().catch((err) => {
  console.error('Failed to start', err);
  process.exit(1);
});
