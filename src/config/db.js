const mongoose = require('mongoose');
const config = require('./index');

async function connectDb() {
  await mongoose.connect(config.mongoUri);
  await Promise.all(Object.values(mongoose.models).map((m) => m.createIndexes()));
  console.log('MongoDB connected');
}

module.exports = { connectDb };
