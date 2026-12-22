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
const { apiReference }  = require('@scalar/express-api-reference');

const env                        = require('./config/env');
const { query }                  = require('./config/db');
const { loadLuaScript }          = require('./services/redisService');
const { initStream }             = require('./services/streamService');
const { initSocket }             = require('./services/socketService');

// ── Routes ──────────────────────────────────────────────────────────────────
const checkoutRoutes = require('./routes/checkout.routes');
const paymentRoutes  = require('./routes/payment.routes');
const itemsRoutes    = require('./routes/items.routes');
const metricsRoutes  = require('./routes/metrics.routes');
const adminRoutes    = require('./routes/admin.routes');

// ── App & HTTP server ────────────────────────────────────────────────────────
const app    = express();
const server = http.createServer(app);

app.set('trust proxy', 1);
app.use(express.json());

// ── Root redirect & health check ─────────────────────────────────────────────
app.get('/', (_req, res) => res.redirect('/docs'));

app.get('/health', (_req, res) => {
  res.json({ status: 'ok', instance: env.INSTANCE_ID, ts: new Date().toISOString() });
});

// ── API routes ────────────────────────────────────────────────────────────────
app.use('/api/orders/checkout', checkoutRoutes);
app.use('/api/orders',          paymentRoutes);
app.use('/api/items',           itemsRoutes);
app.use('/api/metrics',         metricsRoutes);
app.use('/api/admin',           adminRoutes);

// ── Scalar interactive API docs at /docs ─────────────────────────────────────
app.use('/docs', apiReference({
  spec: { url: '/openapi.json' },
  theme: 'purple',
}));

// Serve the raw spec so Scalar can fetch it
app.get('/openapi.json', (_req, res) => {
  res.sendFile(path.join(__dirname, 'docs/openapi.json'));
});

const workers = [];

function startEmbeddedWorkers() {
  const workerFiles = [
    'workers/dbSyncWorker.js',
    'workers/autoReclaimWorker.js',
  ];
  for (const file of workerFiles) {
    workers.push(fork(path.join(__dirname, file)));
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
    console.log(`[RushLock] 📖  API docs → http://localhost:${port}/docs`);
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
process.on('SIGTERM', () => {
  console.log('[RushLock] SIGTERM — closing HTTP server & draining workers...');
  for (const w of workers) w.kill('SIGTERM');

  const serverClosed = new Promise(resolve => server.close(resolve));

  Promise.all([serverClosed, waitForWorkersExit()]).then(() => {
    console.log('[RushLock] Shutdown complete');
    process.exit(0);
  });
});

start().catch((err) => {
  console.error('[RushLock] Startup failed:', err);
  process.exit(1);
});

module.exports = { app, server };

