const express = require('express');
const { errorHandler, notFoundHandler } = require('./middleware/error-handler');

const app = express();
app.disable('x-powered-by');

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
});

const authHits = new Map();
function authRateLimit(req, res, next) {
  const ip = req.ip || 'unknown';
  const now = Date.now();
  const windowMs = 60_000;
  const maxRequests = 60;
  if (authHits.size > 10_000) {
    for (const [k, v] of authHits) {
      if (now > v.resetAt) authHits.delete(k);
    }
  }
  const entry = authHits.get(ip);
  if (!entry || now > entry.resetAt) {
    authHits.set(ip, { count: 1, resetAt: now + windowMs });
    return next();
  }
  entry.count += 1;
  if (entry.count > maxRequests) {
    return res.status(429).json({ success: false, message: 'Too many requests, try again later' });
  }
  next();
}

// Raw body is kept for the payment webhook (gateways sign the raw body).
app.use(
  express.json({
    limit: '1mb',
    verify: (req, res, buf) => {
      req.rawBody = buf.toString('utf8');
    },
  }),
);

app.get('/health', (req, res) => res.json({ ok: true }));

app.use('/auth/login', authRateLimit);
app.use('/auth/register', authRateLimit);
app.use('/auth', require('./modules/auth/auth.routes'));
app.use('/stores', require('./modules/stores/stores.routes'));
app.use('/categories', require('./modules/categories/categories.routes'));
app.use('/products', require('./modules/products/products.routes'));
app.use('/home', require('./modules/home/home.routes'));
app.use('/vendor', require('./modules/vendor/vendor.routes'));
app.use('/orders', require('./modules/orders/orders.routes'));
app.use('/payments', require('./modules/payments/payments.routes'));

app.use(notFoundHandler);
app.use(errorHandler);

module.exports = app;
