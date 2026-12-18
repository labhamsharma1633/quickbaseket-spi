const { Schema, model, Types } = require('mongoose');

/**
 * Durable outbox/job record for post-order side effects (notifications, invoice, rider).
 * Each sub-step is tracked individually so retries never repeat already-completed work.
 */
const orderJobSchema = new Schema(
  {
    orderId: { type: Types.ObjectId, ref: 'Order', required: true, unique: true },
    status: {
      type: String,
      enum: ['pending', 'processing', 'completed', 'failed'],
      default: 'pending',
    },
    attempts: { type: Number, default: 0 },
    maxAttempts: { type: Number, default: 10 },
    nextRunAt: { type: Date, default: () => new Date() },
    lockedUntil: { type: Date, default: null },
    lastError: { type: String, default: null },
    steps: {
      customerNotified: { type: Boolean, default: false },
      storeNotified: { type: Boolean, default: false },
      invoiceNumber: { type: String, default: null },
      riderName: { type: String, default: null },
    },
  },
  { timestamps: true },
);

orderJobSchema.index({ status: 1, nextRunAt: 1, lockedUntil: 1 });

module.exports = model('OrderJob', orderJobSchema);
