const crypto = require('crypto');
const mongoose = require('mongoose');
const { Types } = mongoose;
const User = require('../../models/user.model');
const Product = require('../../models/product.model');
const Inventory = require('../../models/inventory.model');
const Order = require('../../models/order.model');
const OrderItem = require('../../models/order-item.model');
const Payment = require('../../models/payment.model');
const WalletTransaction = require('../../models/wallet-transaction.model');
const OrderJob = require('../../models/order-job.model');
const Counter = require('../../models/counter.model');
const IdempotencyKey = require('../../models/idempotency-key.model');
const orderJobsWorker = require('../../workers/order-jobs.worker');
const { haversineKm, deliveryFeeForKm } = require('../../utils/geo');
const { HttpError, badRequest, notFound, forbidden } = require('../../utils/http-error');

async function nextOrderNumber() {
  const existing = await Counter.findById('orderNumber').lean();
  if (!existing) {
    const [count, last] = await Promise.all([
      Order.countDocuments(),
      Order.findOne({}, { orderNumber: 1 }).sort({ orderNumber: -1 }).lean(),
    ]);
    const parsed = last && /^QB(\d+)$/.test(last.orderNumber) ? Number(last.orderNumber.slice(2)) : 100000;
    const seedSeq = Math.max(100000 + count, parsed);
    await Counter.findOneAndUpdate(
      { _id: 'orderNumber' },
      { $setOnInsert: { seq: seedSeq } },
      { upsert: true },
    );
  }

  const doc = await Counter.findOneAndUpdate(
    { _id: 'orderNumber' },
    { $inc: { seq: 1 } },
    { upsert: true, new: true },
  ).lean();
  return `QB${doc.seq}`;
}

function validatePlaceOrder(body) {
  const { storeId, items, paymentMethod, deliveryAddress } = body || {};
  if (!storeId || typeof storeId !== 'string' || !Types.ObjectId.isValid(storeId)) {
    throw badRequest('valid storeId is required');
  }
  if (!Array.isArray(items) || items.length === 0) throw badRequest('items are required');
  for (const it of items) {
    if (!it || typeof it.productId !== 'string' || !Types.ObjectId.isValid(it.productId)) {
      throw badRequest('invalid productId');
    }
    if (!Number.isInteger(it.quantity) || it.quantity < 1) throw badRequest('invalid quantity');
  }
  if (!['wallet', 'online', 'cod'].includes(paymentMethod)) throw badRequest('invalid paymentMethod');
  if (
    !deliveryAddress ||
    typeof deliveryAddress.line1 !== 'string' ||
    !deliveryAddress.line1.trim() ||
    !Number.isFinite(deliveryAddress.lat) ||
    !Number.isFinite(deliveryAddress.lng) ||
    deliveryAddress.lat < -90 ||
    deliveryAddress.lat > 90 ||
    deliveryAddress.lng < -180 ||
    deliveryAddress.lng > 180
  ) {
    throw badRequest('deliveryAddress with line1, lat, lng is required');
  }
}

/**
 * Places an order.
 * Body: { storeId, items: [{ productId, quantity, price }], paymentMethod, deliveryAddress: { line1, lat, lng } }
 * `price` is the price the app showed the customer on the product screen (verified against server price).
 */
async function placeOrder(customer, body, headerIdempotencyKey) {
  validatePlaceOrder(body);
  const { storeId, items, paymentMethod, deliveryAddress } = body;

  const rawKey =
    typeof headerIdempotencyKey === 'string' && headerIdempotencyKey.trim()
      ? headerIdempotencyKey.trim()
      : typeof body.idempotencyKey === 'string' && body.idempotencyKey.trim()
        ? body.idempotencyKey.trim()
        : null;

  let requestHash = null;
  if (rawKey) {
    requestHash = crypto
      .createHash('sha256')
      .update(JSON.stringify({ storeId, items, paymentMethod, deliveryAddress }))
      .digest('hex');

    const existingIdemp = await IdempotencyKey.findOne({
      userId: customer._id,
      key: rawKey,
    }).lean();
    if (existingIdemp) {
      if (existingIdemp.requestHash !== requestHash) {
        throw new HttpError(409, 'Idempotency-Key reused with different request payload');
      }
      return existingIdemp.responseData;
    }
  }

  const store = await User.findById(storeId)
    .select('role isActive isOpen storeName storeLat storeLng storeRadiusKm')
    .lean();
  if (!store || store.role !== 'vendor' || !store.isActive) throw notFound('Store not found');
  if (!store.isOpen) throw badRequest('Store is closed');

  const distanceKm = haversineKm(deliveryAddress.lat, deliveryAddress.lng, store.storeLat, store.storeLng);
  if (distanceKm > (store.storeRadiusKm || 8)) throw badRequest('Store does not deliver to this address');

  // Merge duplicate productIds in items so total requested quantity is checked atomically.
  const mergedItems = new Map();
  for (const it of items) {
    const prev = mergedItems.get(it.productId);
    if (prev) {
      if (it.price != null && prev.price != null && it.price !== prev.price) {
        throw badRequest('Conflicting prices for duplicate product in cart');
      }
      prev.quantity += it.quantity;
      if (prev.price == null && it.price != null) prev.price = it.price;
    } else {
      mergedItems.set(it.productId, {
        productId: it.productId,
        quantity: it.quantity,
        price: it.price,
      });
    }
  }

  const productIds = [...mergedItems.keys()];
  const products = await Product.find({ _id: { $in: productIds } })
    .select('name price status vendorId')
    .lean();
  const productById = new Map(products.map((p) => [String(p._id), p]));

  const lines = [];
  let itemTotal = 0;
  for (const it of mergedItems.values()) {
    const product = productById.get(it.productId);
    if (!product || product.status !== 'active' || String(product.vendorId) !== String(store._id)) {
      throw badRequest(`Product ${it.productId} is not available in this store`);
    }
    if (it.price != null && (typeof it.price !== 'number' || it.price !== product.price)) {
      throw badRequest(`Price changed for ${product.name}; please refresh your cart`);
    }
    const unitPrice = product.price;
    lines.push({ product, quantity: it.quantity, unitPrice });
    itemTotal += unitPrice * it.quantity;
  }

  const deliveryFee = deliveryFeeForKm(distanceKm);
  const grandTotal = itemTotal + deliveryFee;
  const orderNumber = await nextOrderNumber();

  let summary;
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      // 1. atomically reserve/decrement stock for every item
      for (const l of lines) {
        const updatedInv = await Inventory.findOneAndUpdate(
          { productId: l.product._id, stock: { $gte: l.quantity } },
          { $inc: { stock: -l.quantity } },
          { session, new: true },
        );
        if (!updatedInv) {
          throw badRequest(`${l.product.name} is out of stock`);
        }
      }

      // 2. atomically debit wallet if chosen
      let paymentStatus = 'pending';
      if (paymentMethod === 'wallet') {
        const debited = await User.findOneAndUpdate(
          { _id: customer._id, walletBalance: { $gte: grandTotal } },
          { $inc: { walletBalance: -grandTotal } },
          { session, new: true },
        );
        if (!debited) throw badRequest('Insufficient wallet balance');
        paymentStatus = 'paid';
      }

      // 3. create order, items, wallet txn, and durable outbox job inside the same transaction
      const [order] = await Order.create(
        [
          {
            orderNumber,
            userId: customer._id,
            vendorId: store._id,
            paymentMethod,
            paymentStatus,
            itemTotal,
            deliveryFee,
            grandTotal,
            deliveryAddress,
          },
        ],
        { session },
      );

      await OrderItem.insertMany(
        lines.map((l) => ({
          orderId: order._id,
          productId: l.product._id,
          name: l.product.name,
          price: l.unitPrice,
          quantity: l.quantity,
          lineTotal: l.unitPrice * l.quantity,
        })),
        { session },
      );

      if (paymentMethod === 'wallet') {
        await WalletTransaction.create(
          [
            {
              userId: customer._id,
              orderId: order._id,
              type: 'debit',
              amount: grandTotal,
              reason: 'order_payment',
            },
          ],
          { session },
        );
      }

      await OrderJob.create([{ orderId: order._id }], { session });

      summary = formatOrderSummary(order, store);

      if (rawKey) {
        await IdempotencyKey.create(
          [
            {
              userId: customer._id,
              key: rawKey,
              requestHash,
              statusCode: 201,
              responseData: summary,
            },
          ],
          { session },
        );
      }
    });
  } catch (err) {
    if (rawKey && err && err.code === 11000) {
      const existingIdemp = await IdempotencyKey.findOne({
        userId: customer._id,
        key: rawKey,
      }).lean();
      if (existingIdemp) {
        if (existingIdemp.requestHash !== requestHash) {
          throw new HttpError(409, 'Idempotency-Key reused with different request payload');
        }
        return existingIdemp.responseData;
      }
    }
    throw err;
  } finally {
    await session.endSession();
  }

  orderJobsWorker.wakeUp();
  return summary;
}

function formatOrderSummary(order, store) {
  return {
    id: String(order._id),
    orderNumber: order.orderNumber,
    status: order.status,
    paymentMethod: order.paymentMethod,
    paymentStatus: order.paymentStatus,
    itemTotal: order.itemTotal,
    deliveryFee: order.deliveryFee,
    grandTotal: order.grandTotal,
    store: store ? { id: String(store._id), name: store.storeName } : null,
    invoiceNumber: order.invoiceNumber,
    riderName: order.riderName,
    createdAt: order.createdAt,
  };
}

/** Logged-in customer's order history, newest first. Query: page, limit */
async function listMyOrders(customer, query) {
  const page = Math.max(1, Number(query.page) || 1);
  const limit = Math.min(50, Math.max(1, Number(query.limit) || 10));

  const [orders, total] = await Promise.all([
    Order.find({ userId: customer._id })
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    Order.countDocuments({ userId: customer._id }),
  ]);

  if (orders.length === 0) {
    return { items: [], page, limit, total };
  }

  const orderIds = orders.map((o) => o._id);
  const vendorIds = [...new Set(orders.map((o) => String(o.vendorId)))].map(
    (id) => new Types.ObjectId(id),
  );

  const [itemStats, stores] = await Promise.all([
    OrderItem.aggregate([
      { $match: { orderId: { $in: orderIds } } },
      { $sort: { _id: 1 } },
      {
        $group: {
          _id: '$orderId',
          itemCount: { $sum: '$quantity' },
          firstItemName: { $first: '$name' },
        },
      },
    ]),
    User.find({ _id: { $in: vendorIds } })
      .select('storeName')
      .lean(),
  ]);

  const statsByOrderId = new Map(itemStats.map((s) => [String(s._id), s]));
  const storeById = new Map(stores.map((s) => [String(s._id), s]));

  const items = orders.map((o) => {
    const st = statsByOrderId.get(String(o._id));
    const store = storeById.get(String(o.vendorId));
    return {
      ...formatOrderSummary(o, store),
      itemCount: st ? st.itemCount : 0,
      firstItemName: st ? st.firstItemName : null,
    };
  });

  return { items, page, limit, total };
}

async function getOrderDetails(customer, orderId) {
  if (!Types.ObjectId.isValid(orderId)) throw notFound('Order not found');
  const order = await Order.findById(orderId).lean();
  if (!order) throw notFound('Order not found');
  if (String(order.userId) !== String(customer._id)) throw forbidden();

  const [items, store, payments] = await Promise.all([
    OrderItem.find({ orderId: order._id }),
    User.findById(order.vendorId),
    Payment.find({ orderId: order._id }),
  ]);

  return {
    ...formatOrderSummary(order, store),
    deliveryAddress: order.deliveryAddress,
    items: items.map((i) => ({
      productId: String(i.productId),
      name: i.name,
      price: i.price,
      quantity: i.quantity,
      lineTotal: i.lineTotal,
    })),
    payments: payments.map((p) => ({ gatewayRef: p.gatewayRef, amount: p.amount, status: p.status })),
  };
}

module.exports = { placeOrder, listMyOrders, getOrderDetails, formatOrderSummary };
