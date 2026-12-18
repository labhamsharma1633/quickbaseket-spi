const Redis = require('ioredis');
const config = require('./index');

let client = null;
let ready = false;
const inflight = new Map();

function createClient() {
  if (client) return client;
  client = new Redis(config.redisUrl, {
    lazyConnect: true,
    enableOfflineQueue: false,
    maxRetriesPerRequest: 1,
    connectTimeout: 500,
    commandTimeout: 300,
    retryStrategy: (times) => Math.min(times * 500, 5000),
  });

  client.on('ready', () => {
    ready = true;
  });
  client.on('close', () => {
    ready = false;
  });
  client.on('end', () => {
    ready = false;
  });
  client.on('error', () => {
    ready = false;
  });

  return client;
}

async function connectRedis() {
  const c = createClient();
  try {
    await c.connect();
    ready = true;
    console.log('Redis connected');
  } catch (err) {
    ready = false;
    console.warn(`Redis unavailable at startup (${err.message}); continuing without cache`);
  }
}

async function disconnectRedis() {
  if (!client) return;
  try {
    await client.quit();
  } catch {
    client.disconnect();
  } finally {
    ready = false;
  }
}

async function cacheGet(key) {
  if (!client || !ready) return null;
  try {
    const raw = await client.get(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

async function cacheSet(key, value, ttlSeconds) {
  if (!client || !ready) return;
  try {
    await client.set(key, JSON.stringify(value), 'EX', ttlSeconds);
  } catch {
    // Graceful fallback when Redis is unavailable
  }
}

async function cacheDel(...keys) {
  if (!client || !ready || keys.length === 0) return;
  try {
    await client.del(...keys);
  } catch {
    // Graceful fallback when Redis is unavailable
  }
}

async function cacheIncr(key, ttlSeconds = 300) {
  if (!client || !ready) return null;
  try {
    const val = await client.incr(key);
    if (ttlSeconds > 0) await client.expire(key, ttlSeconds);
    return val;
  } catch {
    return null;
  }
}

/**
 * Cache-aside helper with in-process singleflight coalescing so concurrent
 * cache misses don't stampede MongoDB, and graceful fallback if Redis is down.
 */
async function cached(key, ttlSeconds, loader) {
  const hit = await cacheGet(key);
  if (hit !== null) return hit;

  if (inflight.has(key)) {
    return inflight.get(key);
  }

  const promise = (async () => {
    try {
      const value = await loader();
      await cacheSet(key, value, ttlSeconds);
      return value;
    } finally {
      inflight.delete(key);
    }
  })();

  inflight.set(key, promise);
  return promise;
}

module.exports = {
  connectRedis,
  disconnectRedis,
  cacheGet,
  cacheSet,
  cacheDel,
  cacheIncr,
  cached,
};
