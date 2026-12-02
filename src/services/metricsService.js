const { getRedisClient } = require('../config/redis');
const env                = require('../config/env');

const BUCKETS = [
  { key: 'lat:le_5',    upper: 5,        lower: 0 },
  { key: 'lat:le_10',   upper: 10,       lower: 5 },
  { key: 'lat:le_25',   upper: 25,       lower: 10 },
  { key: 'lat:le_50',   upper: 50,       lower: 25 },
  { key: 'lat:le_100',  upper: 100,      lower: 50 },
  { key: 'lat:le_250',  upper: 250,      lower: 100 },
  { key: 'lat:le_500',  upper: 500,      lower: 250 },
  { key: 'lat:le_1000', upper: 1000,     lower: 500 },
  { key: 'lat:le_inf',  upper: Infinity, lower: 1000 },
];

const METRICS_TTL_SEC = 120;
const FLUSH_MS        = 250;

let pending    = new Map();
let flushTimer = null;

function bucketKeyForMs(ms) {
  for (const b of BUCKETS) {
    if (ms <= b.upper) return b.key;
  }
  return 'lat:le_inf';
}

function recordRequest(statusCode, durationMs, sec = Math.floor(Date.now() / 1000)) {
  let entry = pending.get(sec);
  if (!entry) {
    entry = {};
    pending.set(sec, entry);
  }

  const cls = `${Math.floor(statusCode / 100)}xx`;
  const lat = bucketKeyForMs(durationMs);

  entry.req                  = (entry.req || 0) + 1;
  entry[`status:${cls}`]     = (entry[`status:${cls}`] || 0) + 1;
  entry[`inst:${env.INSTANCE_ID}`] = (entry[`inst:${env.INSTANCE_ID}`] || 0) + 1;
  entry[lat]                 = (entry[lat] || 0) + 1;

  if (statusCode === 409 || statusCode === 429) {
    entry[`status:${statusCode}`] = (entry[`status:${statusCode}`] || 0) + 1;
  }
}

async function flushMetrics() {
  if (pending.size === 0) return;

  const batch = pending;
  pending = new Map();

  const redis    = getRedisClient();
  const pipeline = redis.pipeline();

  for (const [sec, counts] of batch.entries()) {
    const key = `metrics:${sec}`;
    for (const [field, delta] of Object.entries(counts)) {
      pipeline.hincrby(key, field, delta);
    }
    pipeline.expire(key, METRICS_TTL_SEC);
  }

  await pipeline.exec();
}

function startMetricsFlusher() {
  if (flushTimer) return flushTimer;
  flushTimer = setInterval(() => {
    flushMetrics().catch((err) => {
      console.error('[Metrics] Flush error:', err.message);
    });
  }, FLUSH_MS);
  if (flushTimer.unref) flushTimer.unref();
  return flushTimer;
}

function stopMetricsFlusher() {
  if (flushTimer) {
    clearInterval(flushTimer);
    flushTimer = null;
  }
}

function metricsMiddleware(req, res, next) {
  if (!req.path.startsWith('/api/') || req.path.startsWith('/api/metrics')) {
    return next();
  }
  const start = process.hrtime.bigint();
  res.on('finish', () => {
    const durationMs = Number(process.hrtime.bigint() - start) / 1e6;
    recordRequest(res.statusCode, durationMs);
  });
  return next();
}

function computePercentile(hash, total, p) {
  if (!total || total <= 0) return 0;
  const target = total * p;
  let cum = 0;

  for (const b of BUCKETS) {
    const count = Number(hash[b.key] || 0);
    if (cum + count >= target && count > 0) {
      const cap   = Number.isFinite(b.upper) ? b.upper : 2000;
      const ratio = (target - cum) / count;
      return Math.round((b.lower + ratio * (cap - b.lower)) * 10) / 10;
    }
    cum += count;
  }
  return 0;
}

function summarizeHashes(hashes, windowSec) {
  const merged    = {};
  const statuses  = {};
  const instances = {};

  for (const h of hashes) {
    if (!h) continue;
    for (const [k, v] of Object.entries(h)) {
      const n = parseInt(v, 10) || 0;
      merged[k] = (merged[k] || 0) + n;
      if (k.startsWith('status:')) {
        const name = k.slice(7);
        statuses[name] = (statuses[name] || 0) + n;
      } else if (k.startsWith('inst:')) {
        const name = k.slice(5);
        instances[name] = (instances[name] || 0) + n;
      }
    }
  }

  const totalReq = merged.req || 0;
  return {
    windowSec,
    totalReq,
    rps:       Math.round((totalReq / Math.max(1, windowSec)) * 10) / 10,
    p50Ms:     computePercentile(merged, totalReq, 0.50),
    p95Ms:     computePercentile(merged, totalReq, 0.95),
    statuses,
    instances,
  };
}

async function fetchMetricsBuckets(seconds) {
  const redis    = getRedisClient();
  const nowSec   = Math.floor(Date.now() / 1000);
  const secs     = [];
  const pipeline = redis.pipeline();

  for (let i = seconds - 1; i >= 0; i--) {
    const s = nowSec - i;
    secs.push(s);
    pipeline.hgetall(`metrics:${s}`);
  }

  const results = await pipeline.exec();
  return secs.map((sec, idx) => ({
    sec,
    hash: results[idx] && !results[idx][0] ? results[idx][1] : {},
  }));
}

async function getMetricsWindow(seconds = 3) {
  const rows = await fetchMetricsBuckets(seconds);
  return summarizeHashes(rows.map(r => r.hash), seconds);
}

async function getMetricsHistory(seconds = 60) {
  const rows = await fetchMetricsBuckets(seconds);
  return rows.map(({ sec, hash }) => ({
    sec,
    ...summarizeHashes([hash], 1),
  }));
}

async function getLiveInventorySnapshot() {
  const redis       = getRedisClient();
  const itemIds     = await redis.smembers('items:active');
  const stockKeys   = itemIds.map(id => `item:${id}:stock`);
  const stockValues = stockKeys.length ? await redis.mget(...stockKeys) : [];

  const items = {};
  itemIds.forEach((itemId, i) => {
    if (stockValues[i] !== null) {
      items[itemId] = parseInt(stockValues[i], 10);
    }
  });

  const [pendingHolds, streamLength] = await Promise.all([
    redis.zcard('holds:expiry'),
    redis.xlen('orders:stream'),
  ]);

  return { items, pendingHolds, streamLength };
}

module.exports = {
  BUCKETS,
  recordRequest,
  flushMetrics,
  startMetricsFlusher,
  stopMetricsFlusher,
  metricsMiddleware,
  computePercentile,
  summarizeHashes,
  getMetricsWindow,
  getMetricsHistory,
  getLiveInventorySnapshot,
};

