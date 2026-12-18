const Order = require('../models/order.model');
const OrderJob = require('../models/order-job.model');
const User = require('../models/user.model');
const notificationClient = require('../integrations/notification.client');
const invoiceClient = require('../integrations/invoice.client');
const riderClient = require('../integrations/rider.client');

const LEASE_MS = 30_000;
const POLL_INTERVAL_MS = 2_000;
const MAX_CONCURRENCY = 5;

let timer = null;
let activeCount = 0;
let running = false;

async function claimNextJob() {
  const now = new Date();
  return OrderJob.findOneAndUpdate(
    {
      status: { $in: ['pending', 'processing'] },
      nextRunAt: { $lte: now },
      $or: [{ lockedUntil: null }, { lockedUntil: { $lt: now } }],
    },
    {
      $set: {
        status: 'processing',
        lockedUntil: new Date(now.getTime() + LEASE_MS),
      },
    },
    { sort: { nextRunAt: 1 }, new: true },
  );
}

async function processJob(job) {
  const order = await Order.findById(job.orderId).lean();
  if (!order) {
    await OrderJob.updateOne(
      { _id: job._id },
      { $set: { status: 'failed', lockedUntil: null, lastError: 'Order not found' } },
    );
    return;
  }

  const customer = !job.steps.customerNotified
    ? await User.findById(order.userId).select('phone').lean()
    : null;

  const tasks = [];

  if (!job.steps.customerNotified && customer) {
    tasks.push(
      notificationClient.sendOrderPlaced(order, customer).then(async () => {
        await OrderJob.updateOne({ _id: job._id }, { $set: { 'steps.customerNotified': true } });
      }),
    );
  }

  if (!job.steps.storeNotified) {
    tasks.push(
      notificationClient.sendStoreNewOrder(order).then(async () => {
        await OrderJob.updateOne({ _id: job._id }, { $set: { 'steps.storeNotified': true } });
      }),
    );
  }

  if (!job.steps.invoiceNumber) {
    tasks.push(
      invoiceClient.generateInvoice(order).then(async ({ invoiceNumber }) => {
        await Promise.all([
          Order.updateOne({ _id: order._id }, { $set: { invoiceNumber } }),
          OrderJob.updateOne({ _id: job._id }, { $set: { 'steps.invoiceNumber': invoiceNumber } }),
        ]);
      }),
    );
  }

  if (!job.steps.riderName) {
    tasks.push(
      riderClient.assignRider(order).then(async ({ riderName }) => {
        await Promise.all([
          Order.updateOne({ _id: order._id }, { $set: { riderName } }),
          OrderJob.updateOne({ _id: job._id }, { $set: { 'steps.riderName': riderName } }),
        ]);
      }),
    );
  }

  const results = await Promise.allSettled(tasks);
  const failures = results.filter((r) => r.status === 'rejected').map((r) => r.reason?.message || 'Error');

  if (failures.length === 0) {
    await OrderJob.updateOne(
      { _id: job._id },
      { $set: { status: 'completed', lockedUntil: null, lastError: null } },
    );
    return;
  }

  const nextAttempts = job.attempts + 1;
  const exhaust = nextAttempts >= job.maxAttempts;
  const backoffMs = Math.min(30_000, 500 * 2 ** nextAttempts);

  await OrderJob.updateOne(
    { _id: job._id },
    {
      $set: {
        status: exhaust ? 'failed' : 'pending',
        attempts: nextAttempts,
        nextRunAt: new Date(Date.now() + backoffMs),
        lockedUntil: null,
        lastError: failures.join('; '),
      },
    },
  );
}

async function pump() {
  if (!running) return;
  while (running && activeCount < MAX_CONCURRENCY) {
    let job;
    try {
      job = await claimNextJob();
    } catch {
      break;
    }
    if (!job) break;

    activeCount++;
    processJob(job)
      .catch((err) => {
        console.error('[order-jobs] unexpected error:', err.message);
      })
      .finally(() => {
        activeCount--;
        if (running) setImmediate(pump);
      });
  }
}

function wakeUp() {
  if (running) setImmediate(pump);
}

function start() {
  if (running) return;
  running = true;
  timer = setInterval(pump, POLL_INTERVAL_MS);
  if (timer.unref) timer.unref();
  wakeUp();
}

function stop() {
  running = false;
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}

module.exports = { start, stop, wakeUp, processJob };
