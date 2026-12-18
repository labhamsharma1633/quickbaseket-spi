/**
 * Ensures all Mongoose schema indexes exist on the database.
 * Run: node scripts/ensure-indexes.js
 */
const mongoose = require('mongoose');
const config = require('../src/config');

require('../src/models/user.model');
require('../src/models/category.model');
require('../src/models/product.model');
require('../src/models/inventory.model');
require('../src/models/order.model');
require('../src/models/order-item.model');
require('../src/models/payment.model');
require('../src/models/ledger-entry.model');
require('../src/models/wallet-transaction.model');
require('../src/models/order-job.model');
require('../src/models/counter.model');
require('../src/models/idempotency-key.model');

async function main() {
  await mongoose.connect(config.mongoUri);
  await Promise.all(Object.values(mongoose.models).map((m) => m.createIndexes()));
  console.log('All indexes ensured.');
  await mongoose.disconnect();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
