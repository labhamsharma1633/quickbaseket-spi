const { Schema, model, Types } = require('mongoose');

const idempotencyKeySchema = new Schema({
  userId: { type: Types.ObjectId, ref: 'User', required: true },
  key: { type: String, required: true },
  requestHash: { type: String, required: true },
  statusCode: { type: Number, required: true },
  responseData: { type: Schema.Types.Mixed, required: true },
  createdAt: { type: Date, default: Date.now, expires: 86400 },
});

idempotencyKeySchema.index({ userId: 1, key: 1 }, { unique: true });

module.exports = model('IdempotencyKey', idempotencyKeySchema);
