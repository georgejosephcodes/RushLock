/**
 * simulatorService.js
 *
 * Fires realistic mixed traffic (normal buyers, spam bots, and payment failures)
 * through the real HTTP routes so rate limiting, JWT auth, per-user cap, Lua stock
 * reservation, and live dashboard metrics can be observed under load.
 */

require('dotenv').config({ path: '.env.local', override: false });
require('dotenv').config();

const { v4: uuidv4 } = require('uuid');
const { signJwt }    = require('../middleware/auth');
const env            = require('../config/env');

function buildBuyerHeaders(userId, extra = {}) {
  const headers = { ...extra };
  if (env.JWT_SECRET) {
    headers.authorization = `Bearer ${signJwt({ sub: userId }, env.JWT_SECRET, 300)}`;
  } else {
    headers['x-dev-user-id'] = userId;
  }
  return headers;
}

async function postJson(url, body, headers = {}) {
  const res = await fetch(url, {
    method:  'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body:    body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

async function runSimulation({
  baseUrl         = process.env.SIMULATE_BASE_URL || process.env.BASE_URL || `http://127.0.0.1:${env.PORT}`,
  itemId          = null,
  normalBuyers    = 20,
  spamBots        = 2,
  spamBurst       = 15,
  paymentFailures = 5,
} = {}) {
  const runTag = uuidv4().slice(0, 8);

  // 1. Seed a dedicated simulation item if caller didn't provide one
  let targetItemId = itemId;
  if (!targetItemId) {
    const adminHeaders = env.ADMIN_TOKEN ? { 'x-admin-token': env.ADMIN_TOKEN } : {};
    const created = await postJson(
      `${baseUrl}/api/items`,
      {
        title:       `Sim Drop ${runTag}`,
        priceCents:  1900,
        totalStock:  Math.max(10, normalBuyers),
        saleStartAt: '2026-01-01T00:00:00Z',
      },
      adminHeaders
    );
    if (created.status !== 201) {
      throw new Error(`Failed to seed simulation item (${created.status}): ${JSON.stringify(created.data)}`);
    }
    targetItemId = created.data.id;
  }

  // 2. Normal buyers: checkout -> pay
  const normal = { reserved: 0, confirmed: 0, soldOut: 0, other: 0 };
  const unpaidOrders = [];

  await Promise.all(
    Array.from({ length: normalBuyers }, async (_, i) => {
      const userId = `sim_${runTag}_buyer_${i}`;
      const co = await postJson(
        `${baseUrl}/api/orders/checkout`,
        { itemId: targetItemId },
        buildBuyerHeaders(userId, { 'x-idempotency-key': `sim-${runTag}-b-${i}` })
      );

      if (co.status === 202) {
        normal.reserved++;

        // Leave the first two orders unpaid so paymentFailures can attack one and pendingHolds stays visible
        if (i < 2) {
          unpaidOrders.push({ orderId: co.data.orderId, userId });
        } else {
          const pay = await postJson(
            `${baseUrl}/api/orders/${co.data.orderId}/pay`,
            null,
            buildBuyerHeaders(userId)
          );
          if (pay.status === 200) normal.confirmed++;
        }
      } else if (co.status === 409 && co.data.status === 'SOLD_OUT') {
        normal.soldOut++;
      } else {
        normal.other++;
      }
    })
  );

  // 3. Spam bots: one identity fires rapid bursts with fresh keys (hits 409 ALREADY_RESERVED + 429)
  const spam = { total: 0, rateLimited429: 0, capped409: 0, reserved: 0, other: 0 };
  await Promise.all(
    Array.from({ length: spamBots }, (_, b) => {
      const botUser = `sim_${runTag}_bot_${b}`;
      return Promise.all(
        Array.from({ length: spamBurst }, async (_, k) => {
          spam.total++;
          const res = await postJson(
            `${baseUrl}/api/orders/checkout`,
            { itemId: targetItemId },
            buildBuyerHeaders(botUser, { 'x-idempotency-key': `sim-${runTag}-bot-${b}-${k}` })
          );
          if (res.status === 429) spam.rateLimited429++;
          else if (res.status === 409) spam.capped409++;
          else if (res.status === 202) spam.reserved++;
          else spam.other++;
        })
      );
    })
  );

  // 4. Payment failures: non-owner steal attempts (403) + missing/expired orderId (410)
  const failures = { forbidden403: 0, expired410: 0, other: 0 };
  await Promise.all(
    Array.from({ length: paymentFailures }, async (_, i) => {
      if (i % 2 === 0 && unpaidOrders[0]) {
        const res = await postJson(
          `${baseUrl}/api/orders/${unpaidOrders[0].orderId}/pay`,
          null,
          buildBuyerHeaders(`sim_${runTag}_thief_${i}`)
        );
        if (res.status === 403) failures.forbidden403++;
        else failures.other++;
      } else {
        const res = await postJson(
          `${baseUrl}/api/orders/${uuidv4()}/pay`,
          null,
          buildBuyerHeaders(`sim_${runTag}_ghost_${i}`)
        );
        if (res.status === 410) failures.expired410++;
        else failures.other++;
      }
    })
  );

  return {
    itemId: targetItemId,
    normal,
    spam,
    paymentFailures: failures,
  };
}

if (require.main === module) {
  runSimulation({ baseUrl: process.env.BASE_URL || 'http://localhost:8080' })
    .then((summary) => {
      console.log(JSON.stringify(summary, null, 2));
      process.exit(0);
    })
    .catch((err) => {
      console.error('[Simulator] Failed:', err.message);
      process.exit(1);
    });
}

module.exports = { runSimulation };

