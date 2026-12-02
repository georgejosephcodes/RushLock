/**
 * server.js — RushLock entry point
 *
 * Startup sequence:
 *   1. Validate env (Zod — exits on bad config)
 *   2. Load reserve_stock.lua into Redis (SCRIPT LOAD → EVALSHA)
 *   3. Create Redis Stream consumer groups
 *   4. Attach Socket.io + Redis Adapter (cross-replica push)
 *   5. Mount all API routes
 *   6. Mount Scalar interactive docs at /docs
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
const { requireAdmin }           = require('./middleware/admin');
const { runSimulation }          = require('./services/simulatorService');
const {
  metricsMiddleware,
  startMetricsFlusher,
  stopMetricsFlusher,
  flushMetrics,
}                                = require('./services/metricsService');

// ── Routes ──────────────────────────────────────────────────────────────────
const checkoutRoutes = require('./routes/checkout.routes');
const paymentRoutes  = require('./routes/payment.routes');
const itemsRoutes    = require('./routes/items.routes');
const metricsRoutes  = require('./routes/metrics.routes');

// ── App & HTTP server ────────────────────────────────────────────────────────
const app    = express();
const server = http.createServer(app);

app.set('trust proxy', 1);
app.use(express.json());
app.use(metricsMiddleware);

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

app.post('/api/simulate', requireAdmin, async (req, res) => {
  try {
    const clamp = (v, def, max) => Math.min(max, Math.max(1, parseInt(v, 10) || def));
    const summary = await runSimulation({
      itemId:          typeof req.body?.itemId === 'string' ? req.body.itemId : null,
      normalBuyers:    clamp(req.body?.normalBuyers, 20, 100),
      spamBots:        clamp(req.body?.spamBots, 2, 10),
      spamBurst:       clamp(req.body?.spamBurst, 15, 50),
      paymentFailures: clamp(req.body?.paymentFailures, 5, 25),
    });
    return res.json(summary);
  } catch (err) {
    console.error('[Simulate] Error:', err);
    return res.status(500).json({ error: err.message || 'Simulation failed' });
  }
});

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

  // 3. Attach Socket.io + Redis Pub/Sub bridge + metrics flusher
  initSocket(server);
  startMetricsFlusher();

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
  stopMetricsFlusher();
  for (const w of workers) w.kill('SIGTERM');

  const serverClosed = new Promise(resolve => server.close(resolve));
  const metricsFlushed = flushMetrics().catch(() => {});

  Promise.all([serverClosed, metricsFlushed, waitForWorkersExit()]).then(() => {
    console.log('[RushLock] Shutdown complete');
    process.exit(0);
  });
});

start().catch((err) => {
  console.error('[RushLock] Startup failed:', err);
  process.exit(1);
});

module.exports = { app, server };

