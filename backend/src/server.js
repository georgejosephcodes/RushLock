/**
 * server.js — RushLock entry point
 *
 * Startup sequence:
 *   1. Validate env (Zod — exits on bad config)
 *   2. Apply sql/init.sql (idempotent schema)
 *   3. Load all Lua scripts into Redis (SCRIPT LOAD → EVALSHA):
 *      reserve_stock, claim_hold, reclaim_hold, token_bucket, delete_items,
 *      adjust_stock
 *   4. Create Redis Stream consumer group
 *   5. Attach Socket.io + Redis Adapter + order:events Pub/Sub bridge
 *   6. Optionally fork workers (EMBED_WORKERS=true)
 *   7. Listen
 */

const fs                = require('fs');
const path              = require('path');
const { fork }          = require('child_process');
const express           = require('express');
const http              = require('http');

const env                        = require('./config/env');
const { query, pool }            = require('./config/db');
const { getRedisClient }         = require('./config/redis');
const { loadLuaScript }          = require('./services/redisService');
const { initStream }             = require('./services/streamService');
const { initSocket }             = require('./services/socketService');

// ── Routes ──────────────────────────────────────────────────────────────────
const checkoutRoutes = require('./routes/checkout.routes');
const paymentRoutes  = require('./routes/payment.routes');
const itemsRoutes    = require('./routes/items.routes');
const metricsRoutes  = require('./routes/metrics.routes');
const adminRoutes    = require('./routes/admin.routes');
const demoRoutes     = require('./routes/demo.routes');
const { cors }       = require('./middleware/cors');
const {
  securityHeaders,
  requestContext,
  errorHandler,
} = require('./middleware/requestContext');

// ── App & HTTP server ────────────────────────────────────────────────────────
const app    = express();
const server = http.createServer(app);

// Keep-alive timeouts aligned with reverse proxies (Nginx / Render).
server.keepAliveTimeout = 65_000;
server.headersTimeout   = 66_000;
server.requestTimeout   = 30_000;

app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(securityHeaders);
app.use(requestContext);
app.use(cors);
app.use(express.json({ limit: env.MAX_JSON_BODY }));

// ── Root redirect, liveness & readiness checks ───────────────────────────────
app.get('/', (_req, res) => res.redirect('/health'));

app.get('/health', (_req, res) => {
  res.json({ status: 'ok', instance: env.INSTANCE_ID, ts: new Date().toISOString() });
});

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('timeout')), ms);
    if (timer.unref) timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

app.get('/ready', async (_req, res) => {
  const checks = { redis: false, postgres: false };
  await Promise.all([
    withTimeout(getRedisClient().ping(), 2000)
      .then((pong) => { checks.redis = pong === 'PONG'; })
      .catch(() => { checks.redis = false; }),
    withTimeout(query('SELECT 1'), 2000)
      .then(() => { checks.postgres = true; })
      .catch(() => { checks.postgres = false; }),
  ]);
  const ready = checks.redis && checks.postgres;
  return res.status(ready ? 200 : 503).json({
    status: ready ? 'ready' : 'degraded',
    instance: env.INSTANCE_ID,
    checks,
    ts: new Date().toISOString(),
  });
});

// ── API routes ────────────────────────────────────────────────────────────────
app.use('/api/orders/checkout', checkoutRoutes);
app.use('/api/orders',          paymentRoutes);
app.use('/api/items',           itemsRoutes);
app.use('/api/metrics',         metricsRoutes);
app.use('/api/admin',           adminRoutes);
if (env.DEMO_MODE === 'true') app.use('/api/demo', demoRoutes);

app.use(errorHandler);

const workers = [];
let shuttingDown = false;

function startEmbeddedWorkers() {
  const workerFiles = [
    'workers/dbSyncWorker.js',
    'workers/autoReclaimWorker.js',
  ];
  for (const file of workerFiles) {
    const child = fork(path.join(__dirname, file));
    child.on('exit', (code, signal) => {
      if (!shuttingDown) {
        console.error(`[RushLock] Embedded worker ${file} exited unexpectedly (code=${code}, signal=${signal})`);
      }
    });
    workers.push(child);
  }
  console.log(`[RushLock] Embedded ${workers.length} background worker(s)`);
}

// ── Startup ───────────────────────────────────────────────────────────────────
async function start() {
  // 0. Ensure PostgreSQL schema exists (idempotent — safe for managed DBs like Neon)
  const initSqlPath = path.join(__dirname, '../sql/init.sql');
  if (fs.existsSync(initSqlPath)) {
    await query(fs.readFileSync(initSqlPath, 'utf8'));
  }

  // 1. Load Lua script into Redis
  await loadLuaScript();

  // 2. Create Stream consumer groups (idempotent — safe to call on every boot)
  await initStream();

  // 3. Attach Socket.io + Redis Pub/Sub bridge
  initSocket(server);

  // 4. Optionally run workers in child processes (for single-service PaaS like Render)
  if (env.EMBED_WORKERS === 'true') {
    startEmbeddedWorkers();
  }

  // 5. Start listening
  server.listen(env.PORT, () => {
    const port = server.address()?.port ?? env.PORT;
    console.log(`[RushLock] ✅  Instance "${env.INSTANCE_ID}" listening on port ${port}`);
  });
}

function waitForWorkersExit(timeoutMs = 8000) {
  const alive = workers.filter(w => w.exitCode === null && w.signalCode === null);
  if (alive.length === 0) return Promise.resolve();

  return new Promise((resolve) => {
    let remaining = alive.length;
    const timer = setTimeout(() => {
      for (const w of alive) {
        if (w.exitCode === null && w.signalCode === null) w.kill('SIGKILL');
      }
      resolve();
    }, timeoutMs);
    if (timer.unref) timer.unref();

    for (const w of alive) {
      w.once('exit', () => {
        remaining--;
        if (remaining === 0) {
          clearTimeout(timer);
          resolve();
        }
      });
    }
  });
}

// ── Graceful shutdown ─────────────────────────────────────────────────────────
function handleShutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[RushLock] ${signal} — closing HTTP server & draining workers...`);
  for (const w of workers) w.kill('SIGTERM');

  const serverClosed = new Promise(resolve => server.close(resolve));

  Promise.all([serverClosed, waitForWorkersExit()])
    .then(async () => {
      try {
        getRedisClient().disconnect();
        await pool.end();
      } catch {
        // Best-effort cleanup on exit
      }
      console.log('[RushLock] Shutdown complete');
      process.exit(0);
    });
}

process.on('SIGTERM', () => handleShutdown('SIGTERM'));
process.on('SIGINT',  () => handleShutdown('SIGINT'));

start().catch((err) => {
  console.error('[RushLock] Startup failed:', err);
  process.exit(1);
});

module.exports = { app, server };

