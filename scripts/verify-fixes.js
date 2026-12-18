/**
 * Verifies concurrency, idempotency, background jobs, freshness, and security fixes.
 * Run while the API is running: npm run verify
 */
const assert = require('node:assert/strict');
const crypto = require('crypto');
const mongoose = require('mongoose');
const config = require('../src/config');

const BASE = process.env.BASE_URL || 'http://localhost:4000';
const LAT = 12.9716;
const LNG = 77.5946;

async function call(path, opts = {}) {
  const res = await fetch(BASE + path, {
    ...opts,
    headers: { 'content-type': 'application/json', ...(opts.headers || {}) },
  });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

async function login(phone) {
  const r = await call('/auth/login', {
    method: 'POST',
    body: JSON.stringify({ phone, password: 'password123' }),
  });
  assert.equal(r.status, 200, `login failed for ${phone}`);
  return { token: r.body.data.token, user: r.body.data.user, headers: { authorization: `Bearer ${r.body.data.token}` } };
}

function signWebhook(raw) {
  return crypto.createHmac('sha256', config.gatewayWebhookSecret).update(raw).digest('hex');
}

async function main() {
  await mongoose.connect(config.mongoUri);
  const db = mongoose.connection.db;

  const cust2 = await login('9000000002');
  const cust3 = await login('9000000003');
  const vendor = await login('8000000001');

  const nearby = await call(`/stores/nearby?lat=${LAT}&lng=${LNG}`);
  const testStore = nearby.body.data.find((s) => s.id === vendor.user.id) || nearby.body.data[0];
  const prods = await call(`/stores/${testStore.id}/products?limit=20`);
  const targetProduct = prods.body.data.items.find((p) => p.price >= 50 && p.price <= 500) || prods.body.data.items[0];
  const origStock = targetProduct.stock;
  const origPrice = targetProduct.price;

  try {
    // 1. Stock race test: 20 concurrent orders for stock=3
    await call(`/vendor/products/${targetProduct.id}/stock`, {
      method: 'PUT',
      headers: vendor.headers,
      body: JSON.stringify({ stock: 3 }),
    });
    const stockRace = await Promise.all(
      Array.from({ length: 20 }, () =>
        call('/orders', {
          method: 'POST',
          headers: cust2.headers,
          body: JSON.stringify({
            storeId: testStore.id,
            items: [{ productId: targetProduct.id, quantity: 1, price: origPrice }],
            paymentMethod: 'cod',
            deliveryAddress: { line1: 'Race Test', lat: LAT, lng: LNG },
          }),
        }),
      ),
    );
    const stockOk = stockRace.filter((r) => r.status === 201);
    const stockFail = stockRace.filter((r) => r.status === 400);
    assert.equal(stockOk.length, 3, `expected 3 orders to succeed, got ${stockOk.length}`);
    assert.equal(stockFail.length, 17);
    const afterProd = await call(`/products/${targetProduct.id}`);
    assert.equal(afterProd.body.data.stock, 0, 'stock must be 0, never negative');
    console.log('[PASS] Stock concurrency: 20 concurrent orders on stock=3 -> 3 succeeded, 17 rejected, stock=0');

    // 2. Order number uniqueness across concurrent orders
    const orderNums = stockOk.map((r) => r.body.data.orderNumber);
    assert.equal(new Set(orderNums).size, orderNums.length, 'duplicate orderNumber detected');
    console.log(`[PASS] Order numbers unique: ${orderNums.join(', ')}`);

    // 3. Wallet concurrency test
    await call(`/vendor/products/${targetProduct.id}/stock`, {
      method: 'PUT',
      headers: vendor.headers,
      body: JSON.stringify({ stock: 50 }),
    });
    const beforeMe = await call('/auth/me', { headers: cust3.headers });
    const startBal = beforeMe.body.data.walletBalance;
    const beforeTxCount = await db.collection('wallettransactions').countDocuments({ userId: new mongoose.Types.ObjectId(cust3.user.id) });

    const walletRace = await Promise.all(
      Array.from({ length: 15 }, () =>
        call('/orders', {
          method: 'POST',
          headers: cust3.headers,
          body: JSON.stringify({
            storeId: testStore.id,
            items: [{ productId: targetProduct.id, quantity: 1, price: origPrice }],
            paymentMethod: 'wallet',
            deliveryAddress: { line1: 'Wallet Race', lat: LAT, lng: LNG },
          }),
        }),
      ),
    );
    const walletOk = walletRace.filter((r) => r.status === 201);
    const afterMe = await call('/auth/me', { headers: cust3.headers });
    const endBal = afterMe.body.data.walletBalance;
    assert.ok(endBal >= 0, 'walletBalance went negative');
    const spent = walletOk.reduce((s, r) => s + r.body.data.grandTotal, 0);
    assert.equal(startBal - endBal, spent, 'walletBalance mismatch with succeeded orders');
    const afterTxCount = await db.collection('wallettransactions').countDocuments({ userId: new mongoose.Types.ObjectId(cust3.user.id) });
    assert.equal(afterTxCount - beforeTxCount, walletOk.length, 'wallet transaction count mismatch');
    console.log(`[PASS] Wallet concurrency: 15 concurrent orders -> ${walletOk.length} succeeded, balance ${startBal} -> ${endBal}, ledger matches`);

    // 4. Idempotency-Key + fast response + async job completion
    const idempKey = `verify-${Date.now()}`;
    const t0 = performance.now();
    const idempPayload = JSON.stringify({
      storeId: testStore.id,
      items: [{ productId: targetProduct.id, quantity: 1, price: origPrice }],
      paymentMethod: 'cod',
      deliveryAddress: { line1: 'Idemp Test', lat: LAT, lng: LNG },
    });
    const idempResults = await Promise.all(
      Array.from({ length: 5 }, () =>
        call('/orders', {
          method: 'POST',
          headers: { ...cust2.headers, 'idempotency-key': idempKey },
          body: idempPayload,
        }),
      ),
    );
    const orderLatencyMs = Math.round(performance.now() - t0);
    assert.ok(idempResults.every((r) => r.status === 201));
    const uniqueIds = new Set(idempResults.map((r) => r.body.data.id));
    assert.equal(uniqueIds.size, 1, 'Idempotency-Key created multiple orders');
    const conflictRes = await call('/orders', {
      method: 'POST',
      headers: { ...cust2.headers, 'idempotency-key': idempKey },
      body: JSON.stringify({
        storeId: testStore.id,
        items: [{ productId: targetProduct.id, quantity: 2, price: origPrice }],
        paymentMethod: 'cod',
        deliveryAddress: { line1: 'Different', lat: LAT, lng: LNG },
      }),
    });
    assert.equal(conflictRes.status, 409);

    const createdOrderId = idempResults[0].body.data.id;
    let orderDetails;
    for (let i = 0; i < 30; i++) {
      orderDetails = (await call(`/orders/${createdOrderId}`, { headers: cust2.headers })).body.data;
      if (orderDetails.invoiceNumber && orderDetails.riderName) break;
      await new Promise((r) => setTimeout(r, 500));
    }
    assert.ok(orderDetails.invoiceNumber && orderDetails.riderName, 'background job did not complete invoice/rider');
    console.log(`[PASS] Idempotency & async jobs: 5 concurrent retries -> 1 order (${orderLatencyMs}ms), invoice=${orderDetails.invoiceNumber}, rider=${orderDetails.riderName}`);

    // 5. Webhook signature, amount check, and concurrent retry idempotency
    const onlineOrderRes = await call('/orders', {
      method: 'POST',
      headers: cust2.headers,
      body: JSON.stringify({
        storeId: testStore.id,
        items: [{ productId: targetProduct.id, quantity: 1, price: origPrice }],
        paymentMethod: 'online',
        deliveryAddress: { line1: 'Online Test', lat: LAT, lng: LNG },
      }),
    });
    assert.equal(onlineOrderRes.status, 201);
    const onlineOrder = onlineOrderRes.body.data;
    const initRes = await call('/payments/initiate', {
      method: 'POST',
      headers: cust2.headers,
      body: JSON.stringify({ orderId: onlineOrder.id }),
    });
    assert.equal(initRes.status, 200);
    const { gatewayRef, amount } = initRes.body.data;

    // forged signature
    const badHook = await call('/payments/webhook', {
      method: 'POST',
      headers: { 'x-gateway-signature': '0'.repeat(64) },
      body: JSON.stringify({ event: 'payment.success', gatewayRef, orderId: onlineOrder.id, amount }),
    });
    assert.equal(badHook.status, 401);

    // tampered amount
    const badAmtRaw = JSON.stringify({ event: 'payment.success', gatewayRef, orderId: onlineOrder.id, amount: amount + 5000 });
    const badAmt = await call('/payments/webhook', {
      method: 'POST',
      headers: { 'x-gateway-signature': signWebhook(badAmtRaw) },
      body: badAmtRaw,
    });
    assert.equal(badAmt.status, 400);

    // 10 concurrent retries
    const c2Before = (await call('/auth/me', { headers: cust2.headers })).body.data.walletBalance;
    const hookRaw = JSON.stringify({ event: 'payment.success', gatewayRef, orderId: onlineOrder.id, amount });
    const hookSig = signWebhook(hookRaw);
    const hookBurst = await Promise.all(
      Array.from({ length: 10 }, () =>
        call('/payments/webhook', {
          method: 'POST',
          headers: { 'x-gateway-signature': hookSig },
          body: hookRaw,
        }),
      ),
    );
    assert.ok(hookBurst.every((r) => r.status === 200));
    const oid = new mongoose.Types.ObjectId(onlineOrder.id);
    const ledgerCount = await db.collection('ledgerentries').countDocuments({ orderId: oid });
    const cashbackTxCount = await db.collection('wallettransactions').countDocuments({ orderId: oid, reason: 'cashback' });
    const c2After = (await call('/auth/me', { headers: cust2.headers })).body.data.walletBalance;
    assert.equal(ledgerCount, 1, 'store credited multiple times');
    assert.equal(cashbackTxCount, 1, 'cashback credited multiple times');
    assert.equal(c2After - c2Before, Math.round(amount * config.cashbackRate));
    console.log('[PASS] Webhook security & idempotency: forged=401, tampered=400, 10 concurrent retries -> 1 ledger, 1 cashback');

    // 6. IDOR + Security checks
    const idorRes = await call(`/orders/${onlineOrder.id}`, { headers: cust3.headers });
    assert.equal(idorRes.status, 403, 'IDOR: other customer could read order');
    assert.equal('passwordHash' in afterProd.body.data.store, false, 'passwordHash leaked in product store');
    assert.equal('phone' in afterProd.body.data.store, false, 'phone leaked in product store');
    assert.equal('walletBalance' in afterProd.body.data.store, false, 'walletBalance leaked in product store');
    const errRes = await call('/stores/invalid-id');
    assert.equal(errRes.status, 404);
    assert.equal('stack' in errRes.body, false, 'stack trace leaked');
    const priceTamper = await call('/orders', {
      method: 'POST',
      headers: cust2.headers,
      body: JSON.stringify({
        storeId: testStore.id,
        items: [{ productId: targetProduct.id, quantity: 1, price: 1 }],
        paymentMethod: 'cod',
        deliveryAddress: { line1: 'Tamper', lat: LAT, lng: LNG },
      }),
    });
    assert.equal(priceTamper.status, 400);
    const redosRes = await call(`/stores/${testStore.id}/products?q=${encodeURIComponent('((((a+)+)+)+)$')}`);
    assert.equal(redosRes.status, 200);
    console.log('[PASS] IDOR & security: cross-user order=403, no passwordHash/stack leak, price tamper=400, ReDoS safe');

    // 7. Freshness checks (store close & price change)
    await call('/vendor/store', {
      method: 'PATCH',
      headers: vendor.headers,
      body: JSON.stringify({ isOpen: false }),
    });
    const homeClosed = await call(`/home?lat=${LAT}&lng=${LNG}`);
    assert.equal(homeClosed.body.data.stores.some((s) => s.id === testStore.id), false, 'closed store still visible on /home');
    await call('/vendor/store', {
      method: 'PATCH',
      headers: vendor.headers,
      body: JSON.stringify({ isOpen: true }),
    });

    const newPrice = origPrice + 15;
    await call(`/vendor/products/${targetProduct.id}`, {
      method: 'PATCH',
      headers: vendor.headers,
      body: JSON.stringify({ price: newPrice }),
    });
    const prodUpdated = await call(`/products/${targetProduct.id}`);
    assert.equal(prodUpdated.body.data.price, newPrice, 'price update not reflected');
    console.log('[PASS] Freshness: store close & price update reflected immediately');
  } finally {
    await call('/vendor/store', {
      method: 'PATCH',
      headers: vendor.headers,
      body: JSON.stringify({ isOpen: true }),
    }).catch(() => {});
    await call(`/vendor/products/${targetProduct.id}`, {
      method: 'PATCH',
      headers: vendor.headers,
      body: JSON.stringify({ price: origPrice }),
    }).catch(() => {});
    await call(`/vendor/products/${targetProduct.id}/stock`, {
      method: 'PUT',
      headers: vendor.headers,
      body: JSON.stringify({ stock: Math.max(5, origStock) }),
    }).catch(() => {});
    await mongoose.disconnect();
  }
}

main().catch((err) => {
  console.error('VERIFY FAILED:', err);
  process.exit(1);
});
