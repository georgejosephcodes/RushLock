/**
 * benchmark/load-test.js
 *
 * Autocannon load test — simulates a flash sale burst.
 *
 * Usage:
 *   ITEM_ID=<uuid> npm run benchmark
 *   ITEM_ID=<uuid> CONNECTIONS=200 AMOUNT=10000 npm run benchmark
 *
 * When JWT_SECRET is set, pre-signs a pool of unique HS256 buyer JWTs so the
 * benchmark exercises real Authorization verification without hitting a login
 * endpoint per request. Otherwise falls back to unique `x-dev-user-id` values.
 */

'use strict';

require('dotenv').config({ path: '.env.local', override: false });
require('dotenv').config();

const crypto     = require('crypto');
const autocannon = require('autocannon');

const ITEM_ID     = process.env.ITEM_ID     || 'REPLACE_WITH_ITEM_ID';
const BASE_URL    = process.env.BASE_URL    || 'http://localhost:8080';
const CONNECTIONS = parseInt(process.env.CONNECTIONS || '200', 10);
const AMOUNT      = parseInt(process.env.AMOUNT      || '10000', 10);
const JWT_SECRET  = process.env.JWT_SECRET;

if (ITEM_ID === 'REPLACE_WITH_ITEM_ID') {
  console.error('❌  Set ITEM_ID env var: ITEM_ID=<uuid> npm run benchmark');
  process.exit(1);
}

const JWT_HEADER_B64 = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
function signJwt(sub, secret) {
  const nowSec = Math.floor(Date.now() / 1000);
  const body   = Buffer.from(JSON.stringify({ sub, iat: nowSec, exp: nowSec + 3600 })).toString('base64url');
  const data   = `${JWT_HEADER_B64}.${body}`;
  const sig    = crypto.createHmac('sha256', secret).update(data).digest('base64url');
  return `${data}.${sig}`;
}

console.log(`\n🚀  RushLock Load Test`);
console.log(`    Target     : ${BASE_URL}`);
console.log(`    Item       : ${ITEM_ID}`);
console.log(`    Requests   : ${AMOUNT}`);
console.log(`    Connections: ${CONNECTIONS}`);
console.log(`    Auth mode  : ${JWT_SECRET ? 'Bearer JWT (pre-signed pool)' : 'x-dev-user-id'}\n`);

let opts;
if (JWT_SECRET) {
  const tokenPool = Array.from({ length: AMOUNT }, (_, i) => signJwt(`user_${i}`, JWT_SECRET));
  let seq = 0;
  opts = {
    url:         BASE_URL,
    connections: CONNECTIONS,
    amount:      AMOUNT,
    requests: [
      {
        method: 'POST',
        path:   '/api/orders/checkout',
        setupRequest: (req) => {
          const idx = seq++;
          return {
            ...req,
            headers: {
              'content-type':      'application/json',
              'x-idempotency-key': `bench-${idx}`,
              authorization:       `Bearer ${tokenPool[idx % tokenPool.length]}`,
            },
            body: JSON.stringify({ itemId: ITEM_ID }),
          };
        },
      },
    ],
  };
} else {
  opts = {
    url:           `${BASE_URL}/api/orders/checkout`,
    method:        'POST',
    connections:   CONNECTIONS,
    amount:        AMOUNT,
    idReplacement: true,
    headers: {
      'content-type':      'application/json',
      'x-idempotency-key': '[<id>]',
      'x-dev-user-id':     'user_[<id>]',
    },
    body: JSON.stringify({ itemId: ITEM_ID }),
  };
}

const instance = autocannon(opts, (err, result) => {
  if (err) {
    console.error('Benchmark error:', err);
    process.exit(1);
  }

  const p95 = result.latency.p97_5 || result.latency['97.5'] || 'N/A';

  console.log('\n📊  Results\n');
  console.log(`Throughput      : ${result.requests.average.toFixed(0)} req/s`);
  console.log(`Latency p50     : ${result.latency.p50} ms`);
  console.log(`Latency p95     : ${p95} ms`);
  console.log(`Latency p99     : ${result.latency.p99} ms`);
  console.log(`2xx (RESERVED)  : ${result['2xx']}`);
  console.log(`4xx (SOLD_OUT)  : ${result['4xx']}`);
  console.log(`5xx (errors)    : ${result['5xx']}`);
  console.log(`\nDone. Run npm run verify to check zero-oversell integrity.\n`);
});

autocannon.track(instance, { renderProgressBar: true });
