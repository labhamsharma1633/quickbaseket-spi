const crypto = require('crypto');
const mongoose = require('mongoose');
const { Types } = mongoose;
const config = require('../../config');
const User = require('../../models/user.model');
const Order = require('../../models/order.model');
const Payment = require('../../models/payment.model');
const LedgerEntry = require('../../models/ledger-entry.model');
const WalletTransaction = require('../../models/wallet-transaction.model');
const { badRequest, notFound, forbidden, unauthorized } = require('../../utils/http-error');

function verifyWebhookSignature(headers, rawBody, body) {
  const sig = headers && headers['x-gateway-signature'];
  if (typeof sig !== 'string' || !/^[0-9a-f]{64}$/i.test(sig)) {
    throw unauthorized('Invalid webhook signature');
  }
  const payload = typeof rawBody === 'string' ? rawBody : JSON.stringify(body || {});
  const expectedHex = crypto
    .createHmac('sha256', config.gatewayWebhookSecret)
    .update(payload)
    .digest('hex');

  const actual = Buffer.from(sig, 'hex');
  const expected = Buffer.from(expectedHex, 'hex');
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) {
    throw unauthorized('Invalid webhook signature');
  }
}

/**
 * Customer starts an online payment. In production this creates an order at the
 * gateway; here it just returns what the app would pass to the gateway SDK.
 */
async function initiatePayment(customer, { orderId } = {}) {
  if (!orderId || typeof orderId !== 'string' || !Types.ObjectId.isValid(orderId)) {
    throw badRequest('valid orderId is required');
  }
  const order = await Order.findById(orderId);
  if (!order) throw notFound('Order not found');
  if (String(order.userId) !== String(customer._id)) throw forbidden();
  if (order.status === 'cancelled') throw badRequest('Order is cancelled');
  if (order.paymentMethod !== 'online') throw badRequest('Order is not an online payment order');
  if (order.paymentStatus === 'paid') throw badRequest('Order is already paid');

  return {
    orderId: String(order._id),
    amount: order.grandTotal,
    gatewayRef: `pay_${order._id}_${Date.now()}`,
  };
}

/**
 * Called by the payment gateway when a payment succeeds or fails.
 * Body: { event: 'payment.success' | 'payment.failed', gatewayRef, orderId, amount }
 * The gateway signs the raw body with HMAC-SHA256 using GATEWAY_WEBHOOK_SECRET
 * and sends it in the `x-gateway-signature` header (hex).
 * The gateway retries a webhook until it gets a 2xx response.
 */
async function handleGatewayWebhook(headers, rawBody, body) {
  verifyWebhookSignature(headers, rawBody, body);

  const { event, gatewayRef, orderId, amount } = body || {};
  if (
    typeof event !== 'string' ||
    typeof gatewayRef !== 'string' ||
    !gatewayRef.trim() ||
    typeof orderId !== 'string' ||
    !Types.ObjectId.isValid(orderId) ||
    !Number.isFinite(amount) ||
    amount <= 0
  ) {
    throw badRequest('invalid webhook payload');
  }

  let response = { received: true };
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      const order = await Order.findById(orderId).session(session);
      if (!order) throw notFound('Order not found');
      if (order.paymentMethod !== 'online') {
        throw badRequest('Order is not an online payment order');
      }

      if (event === 'payment.failed') {
        if (order.paymentStatus === 'paid') {
          response = { received: true, ignored: true };
          return;
        }
        const existingFailed = await Payment.findOne({ gatewayRef, status: 'failed' }).session(
          session,
        );
        if (existingFailed) {
          response = { received: true, duplicate: true };
          return;
        }
        await Payment.create(
          [{ orderId: order._id, gatewayRef, amount, status: 'failed', raw: body }],
          { session },
        );
        await Order.updateOne(
          { _id: order._id, paymentStatus: 'pending' },
          { $set: { paymentStatus: 'failed' } },
          { session },
        );
        response = { received: true };
        return;
      }

      if (event !== 'payment.success') {
        response = { received: true, ignored: true };
        return;
      }

      if (Math.round(amount * 100) !== Math.round(order.grandTotal * 100)) {
        throw badRequest('Payment amount does not match order total');
      }

      const existingSuccess = await Payment.findOne({ gatewayRef, status: 'success' }).session(
        session,
      );
      if (existingSuccess || order.paymentStatus === 'paid') {
        response = { received: true, duplicate: true };
        return;
      }

      const cashback = Math.round(order.grandTotal * config.cashbackRate);
      const claimed = await Order.findOneAndUpdate(
        { _id: order._id, paymentStatus: { $ne: 'paid' } },
        { $set: { paymentStatus: 'paid', cashbackAmount: cashback } },
        { session, new: true },
      );
      if (!claimed) {
        response = { received: true, duplicate: true };
        return;
      }

      await Payment.create(
        [{ orderId: order._id, gatewayRef, amount: order.grandTotal, status: 'success', raw: body }],
        { session },
      );

      // store's share after the platform commission, always calculated from authoritative order total
      const vendorShare =
        Math.round(order.grandTotal * (1 - config.vendorCommissionRate) * 100) / 100;
      await LedgerEntry.create(
        [
          {
            vendorId: order.vendorId,
            orderId: order._id,
            type: 'credit',
            amount: vendorShare,
            note: `Online payment ${gatewayRef}`,
          },
        ],
        { session },
      );

      // cashback for paying online
      if (cashback > 0) {
        await User.updateOne(
          { _id: order.userId },
          { $inc: { walletBalance: cashback } },
          { session },
        );
        await WalletTransaction.create(
          [
            {
              userId: order.userId,
              orderId: order._id,
              type: 'credit',
              amount: cashback,
              reason: 'cashback',
            },
          ],
          { session },
        );
      }

      response = { received: true };
    });
  } catch (err) {
    if (err && err.code === 11000) {
      return { received: true, duplicate: true };
    }
    throw err;
  } finally {
    await session.endSession();
  }

  return response;
}

module.exports = { initiatePayment, handleGatewayWebhook };
