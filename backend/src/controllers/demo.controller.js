/**
 * demo.controller.js
 *
 * Lets visitors of a public deployment run the simulator without opening the real endpoints.
 * A run gets its own item and a token that works only for that item and that run's buyers.
 */

const crypto = require('crypto');
const { z }  = require('zod');
const env    = require('../config/env');
const { getRedisClient }                    = require('../config/redis');
const { consumeTokenBucket }                = require('../services/redisService');
const { signJwt, verifyJwt, extractBearer } = require('../middleware/auth');
const { insertItem }                        = require('./items.controller');

const RUN_BURST      = 5;
const RUN_PER_SECOND = 0.1;
const TOKEN_TTL_SEC  = 3600;

// Keep these limits equal to DEMO_LIMITS in frontend/src/lib/simulator.ts.
const runSchema = z.object({
  units: z.number().int().min(1).max(100),
  hold:  z.number().int().min(5).max(600),
});
const burstSchema = z.object({
  concurrency: z.number().int().min(1).max(100),
  buyers: z.array(z.object({
    userId: z.string().regex(/^[\w-]{1,64}$/),
    key:    z.string().regex(/^[\w-]{1,128}$/),
  })).min(1).max(200),
});

async function createRun(req, res) {
  try {
    const { allowed, retryAfter } = await consumeTokenBucket(`ratelimit:demo:${req.ip}`, RUN_BURST, RUN_PER_SECOND);
    if (!allowed) {
      res.set('Retry-After', String(retryAfter));
      return res.status(429).json({ error: 'Too many runs', retryAfter });
    }

    const parsed = runSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.flatten().fieldErrors });
    }

    const id   = crypto.randomBytes(6).toString('hex');
    const item = await insertItem({
      title:          `Simulated drop ${id}`,
      // The admin page finds simulations by this text (SIMULATED in the frontend).
      description:    'Created by the RushLock simulator.',
      priceCents:     100,
      totalStock:     parsed.data.units,
      saleStartAt:    new Date(Date.now() - 3_600_000).toISOString(),
      holdTtlSeconds: parsed.data.hold,
    });
    const token = signJwt({ sub: `sim-${id}-`, demoItemId: item.id }, env.JWT_SECRET, TOKEN_TTL_SEC);
    res.set('Cache-Control', 'no-store');
    return res.status(201).json({ id, token, item });
  } catch (err) {
    console.error('[Demo] createRun error:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
}

/**
 * A browser opens few connections per host, so it cannot create a real burst. This sends the
 * checkouts through this server's own HTTP API and streams one JSON line when each request
 * leaves and one when its answer arrives. Same format as frontend/dev/checkoutRelay.ts.
 */
async function sendBurst(req, res) {
  try {
    const token = extractBearer(req.headers.authorization);
    const run   = verifyJwt(token, env.JWT_SECRET);
    if (!run?.demoItemId) return res.status(401).json({ error: 'Missing or expired demo token' });

    const parsed = burstSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.flatten().fieldErrors });
    }

    // One burst per run, so the limit on new runs also limits the load.
    const first = await getRedisClient().set(`demo:burst:${run.sub}`, '1', 'EX', TOKEN_TTL_SEC, 'NX');
    if (!first) return res.status(409).json({ error: 'This run has already been sent.' });

    await stream(req, res, parsed.data, token, run.demoItemId);
  } catch (err) {
    console.error('[Demo] sendBurst error:', err);
    if (res.headersSent) res.end();
    else res.status(500).json({ error: 'Internal server error' });
  }
}

async function stream(req, res, { buyers, concurrency }, token, itemId) {
  const url    = `http://127.0.0.1:${req.socket.localPort}/api/orders/checkout`;
  const cancel = new AbortController();
  res.on('close', () => cancel.abort());
  res.set({ 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store, no-transform' });

  const start = performance.now();
  const emit  = (line) => { if (!res.destroyed) res.write(`${JSON.stringify(line)}\n`); };

  let next = 0;
  const worker = async () => {
    while (next < buyers.length && !cancel.signal.aborted) {
      const n = next++;
      const { userId, key } = buyers[n];
      const sentAt = performance.now();
      emit({ n, sentAt: sentAt - start });
      try {
        const answer = await fetch(url, {
          method:  'POST',
          headers: {
            Authorization:       `Bearer ${token}`,
            'Content-Type':      'application/json',
            'X-Idempotency-Key': key,
            'x-dev-user-id':     userId,
          },
          body:   JSON.stringify({ itemId }),
          signal: AbortSignal.any([cancel.signal, AbortSignal.timeout(30_000)]),
        });
        const body = await answer.json().catch(() => null);
        emit({ n, ms: performance.now() - sentAt, status: answer.status, body });
      } catch {
        emit({ n, ms: performance.now() - sentAt, status: 0, body: null });
      }
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
  res.end();
}

module.exports = { createRun, sendBurst };
