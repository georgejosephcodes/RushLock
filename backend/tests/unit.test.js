'use strict';

process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://rushlock:rushlock@localhost:5433/rushlock';
process.env.REDIS_URL    = process.env.REDIS_URL    || 'redis://localhost:6380';

const { dedupeBatch, isPermanentPgError } = require('../src/services/syncService');
const {
  recordCheckout,
  recordRateLimited,
  getCheckoutSnapshot,
  resetMetrics,
} = require('../src/services/metricsService');
const { securityHeaders, requestContext, errorHandler } = require('../src/middleware/requestContext');
const { parseFields, toRecord } = require('../src/workers/dbSyncWorker');

function makeRes() {
  const headers = {};
  const listeners = {};
  return {
    statusCode: 200,
    headers,
    headersSent: false,
    body: null,
    setHeader(k, v) { headers[k.toLowerCase()] = v; },
    on(ev, fn) { listeners[ev] = fn; },
    emit(ev) { if (listeners[ev]) listeners[ev](); },
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; this.headersSent = true; return this; },
  };
}

describe('syncService unit tests', () => {
  test('dedupeBatch never regresses terminal status back to RESERVED', () => {
    const confirmed = {
      orderId: 'o1', userId: 'u1', itemId: 'i1', status: 'CONFIRMED',
      amountCents: 0, idempotencyKey: 'o1', holdExpiresAt: null,
    };
    const replayedReserve = {
      orderId: 'o1', userId: 'u1', itemId: 'i1', status: 'RESERVED',
      amountCents: 1500, idempotencyKey: 'u1:key-1', holdExpiresAt: '2026-01-01T00:10:00Z',
    };
    const [merged] = dedupeBatch([confirmed, replayedReserve]);
    expect(merged.status).toBe('CONFIRMED');
    expect(merged.amountCents).toBe(1500);
    expect(merged.idempotencyKey).toBe('u1:key-1');
    expect(merged.holdExpiresAt).toBe('2026-01-01T00:10:00Z');
  });

  test('dedupeBatch promotes RESERVED to EXPIRED', () => {
    const [merged] = dedupeBatch([
      { orderId: 'o2', userId: 'u1', itemId: 'i1', status: 'RESERVED', amountCents: 500, idempotencyKey: 'u1:k', holdExpiresAt: '2026-01-01T00:00:00Z' },
      { orderId: 'o2', userId: 'u1', itemId: 'i1', status: 'EXPIRED', amountCents: 0, idempotencyKey: 'o2', holdExpiresAt: null },
    ]);
    expect(merged.status).toBe('EXPIRED');
    expect(merged.amountCents).toBe(500);
    expect(merged.idempotencyKey).toBe('u1:k');
  });

  test('isPermanentPgError classifies constraint/data errors vs transient errors', () => {
    expect(isPermanentPgError({ code: '23505' })).toBe(true);
    expect(isPermanentPgError({ code: '22P02' })).toBe(true);
    expect(isPermanentPgError({ code: '23514' })).toBe(true);
    expect(isPermanentPgError({ code: '23502' })).toBe(true);
    expect(isPermanentPgError({ code: '57P01' })).toBe(false);
    expect(isPermanentPgError({ code: 'ECONNREFUSED' })).toBe(false);
    expect(isPermanentPgError(new Error('network'))).toBe(false);
  });
});

describe('metricsService unit tests', () => {
  beforeEach(resetMetrics);

  test('returns null percentiles when empty and exact percentiles after samples', () => {
    expect(getCheckoutSnapshot().latencyMs).toEqual({ p50: null, p95: null, p99: null });
    for (let i = 1; i <= 100; i++) recordCheckout(i <= 10 ? 'reserved' : 'soldOut', i);
    recordCheckout('alreadyReserved', 5);
    recordCheckout('error', 50);
    recordRateLimited();

    const snap = getCheckoutSnapshot();
    expect(snap.scope).toBe('instance');
    expect(snap.total).toBe(102);
    expect(snap.reserved).toBe(10);
    expect(snap.soldOut).toBe(90);
    expect(snap.alreadyReserved).toBe(1);
    expect(snap.errors).toBe(1);
    expect(snap.rateLimited).toBe(1);
    expect(snap.latencyMs.p50).toBe(50);
    expect(snap.latencyMs.p95).toBe(95);
    expect(snap.latencyMs.p99).toBe(99);
  });
});

describe('auth middleware hardening', () => {
  test('validates nbf, iss, aud, strict Bearer format, and safe demo buyer IDs', () => {
    const prev = {
      JWT_SECRET: process.env.JWT_SECRET,
      JWT_ISSUER: process.env.JWT_ISSUER,
      JWT_AUDIENCE: process.env.JWT_AUDIENCE,
    };
    process.env.JWT_SECRET   = 'unit-secret';
    process.env.JWT_ISSUER   = 'rushlock-api';
    process.env.JWT_AUDIENCE = 'rushlock-web';

    let auth;
    jest.isolateModules(() => {
      auth = require('../src/middleware/auth');
    });

    try {
      const futureNbf = Math.floor(Date.now() / 1000) + 120;
      const notYet    = auth.signJwt({ sub: 'u1', nbf: futureNbf, iss: 'rushlock-api', aud: 'rushlock-web' }, 'unit-secret', 300);
      expect(auth.verifyJwt(notYet, 'unit-secret')).toBeNull();

      const wrongIss = auth.signJwt({ sub: 'u1', iss: 'other', aud: 'rushlock-web' }, 'unit-secret', 60);
      expect(auth.verifyJwt(wrongIss, 'unit-secret')).toBeNull();

      const wrongAud = auth.signJwt({ sub: 'u1', iss: 'rushlock-api', aud: 'other' }, 'unit-secret', 60);
      expect(auth.verifyJwt(wrongAud, 'unit-secret')).toBeNull();

      const good = auth.signJwt({ sub: 'u1', iss: 'rushlock-api', aud: ['rushlock-web'] }, 'unit-secret', 60);
      expect(auth.verifyJwt(good, 'unit-secret')?.sub).toBe('u1');

      expect(auth.extractBearer('Bearer abc.def.ghi')).toBe('abc.def.ghi');
      expect(auth.extractBearer('Bearer abc extra')).toBeNull();
      expect(auth.extractBearer('Basic abc')).toBeNull();

      expect(auth.buyerOf({ sub: 'sim-123-', demoItemId: 'item-1' }, 'sim-123-001')).toBe('sim-123-001');
      expect(auth.buyerOf({ sub: 'sim-123-', demoItemId: 'item-1' }, 'sim-123-bad:id')).toBeNull();
      expect(auth.buyerOf({ sub: 'sim-123-', demoItemId: 'item-1' }, 'other-001')).toBeNull();
    } finally {
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});

describe('requestContext middleware', () => {
  test('sets security headers and safe X-Request-Id', () => {
    const req = { headers: { 'x-request-id': 'bad id with spaces!' }, method: 'GET', originalUrl: '/health' };
    const res = makeRes();
    let nextCalled = false;
    securityHeaders(req, res, () => {
      requestContext(req, res, () => { nextCalled = true; });
    });
    expect(nextCalled).toBe(true);
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-frame-options']).toBe('DENY');
    expect(res.headers['referrer-policy']).toBe('no-referrer');
    expect(res.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
  });

  test('errorHandler returns safe JSON for 400 and 413', () => {
    const req = { requestId: 'req-1', method: 'POST', originalUrl: '/api/orders/checkout' };
    const res413 = makeRes();
    errorHandler({ type: 'entity.too.large' }, req, res413, () => {});
    expect(res413.statusCode).toBe(413);
    expect(res413.body).toEqual({ error: 'Request body too large', requestId: 'req-1' });

    const syntaxErr = new SyntaxError('Unexpected token');
    syntaxErr.status = 400;
    syntaxErr.body = '{bad';
    const res400 = makeRes();
    errorHandler(syntaxErr, req, res400, () => {});
    expect(res400.statusCode).toBe(400);
    expect(res400.body).toEqual({ error: 'Invalid JSON payload', requestId: 'req-1' });
  });
});

describe('dbSyncWorker parsing helpers', () => {
  test('parses OrderReserved with explicit expireAt', () => {
    const exp = Date.now() + 30_000;
    const fields = parseFields([
      'event', 'OrderReserved',
      'orderId', 'ord-1',
      'userId', 'usr-1',
      'itemId', 'itm-1',
      'amountCents', '900',
      'idempotencyKey', 'usr-1:k1',
      'expireAt', String(exp),
    ]);
    const rec = toRecord(fields, '1-0');
    expect(rec).toMatchObject({
      streamId: '1-0',
      orderId: 'ord-1',
      status: 'RESERVED',
      amountCents: 900,
      idempotencyKey: 'usr-1:k1',
    });
    expect(Date.parse(rec.holdExpiresAt)).toBe(exp);
  });

  test('returns null for unknown event type', () => {
    expect(toRecord({ event: 'UnknownEvent' }, '2-0')).toBeNull();
  });
});

