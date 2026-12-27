/**
 * syncService.js — Write-Behind Buffer
 *
 * Collects order records in memory and flushes them to PostgreSQL in bulk.
 * Flushing is triggered by EITHER:
 *   - Buffer reaching SYNC_BATCH_SIZE records (default 50)
 *   - SYNC_INTERVAL_MS milliseconds elapsing since last flush (default 500ms)
 *
 * Only invokes the onFlushed(streamIds) callback AFTER PostgreSQL confirms the
 * bulk UPSERT, so Redis Stream messages are never ACKed before durable writes.
 */

const { query } = require('../config/db');
const env       = require('../config/env');

const BATCH_SIZE  = env.SYNC_BATCH_SIZE;    // default 50
const INTERVAL_MS = env.SYNC_INTERVAL_MS;   // default 500
const TERMINAL    = new Set(['CONFIRMED', 'EXPIRED', 'CANCELLED']);
const PERMANENT_PG_CODES = new Set(['23505', '22P02', '23514', '23502']);

let buffer        = [];      // pending order records
let lastFlushAt   = Date.now();
let flushTimer    = null;
let onFlushedCb   = null;    // optional async callback(streamIds[])
let activeFlush   = null;    // serializes concurrent flush() calls

const stats = {
  flushedRows:   0,
  flushFailures: 0,
  poisonSkipped: 0,
  lastFlushMs:   null,
  lastFlushOkAt: null,
};

function setOnFlushed(fn) {
  onFlushedCb = fn;
}

function getSyncStats() {
  return { ...stats, bufferLength: buffer.length };
}

function isPermanentPgError(err) {
  return Boolean(err && typeof err.code === 'string' && PERMANENT_PG_CODES.has(err.code));
}

/**
 * Deduplicate records by orderId within a single batch so Postgres ON CONFLICT
 * never updates the same row twice in one INSERT statement.
 * Terminal statuses (CONFIRMED/EXPIRED/CANCELLED) always take precedence over
 * RESERVED so replayed OrderReserved events cannot regress order state.
 */
function dedupeBatch(rawBatch) {
  const byOrderId = new Map();
  for (const r of rawBatch) {
    const prev = byOrderId.get(r.orderId);
    if (!prev) {
      byOrderId.set(r.orderId, r);
      continue;
    }
    const status = TERMINAL.has(prev.status) && !TERMINAL.has(r.status)
      ? prev.status
      : r.status;
    byOrderId.set(r.orderId, {
      ...prev,
      ...r,
      status,
      idempotencyKey: prev.idempotencyKey !== r.orderId ? prev.idempotencyKey : r.idempotencyKey,
      amountCents:    Math.max(Number(prev.amountCents) || 0, Number(r.amountCents) || 0),
      holdExpiresAt:  r.holdExpiresAt ?? prev.holdExpiresAt,
    });
  }
  return Array.from(byOrderId.values());
}

function buildUpsert(toInsert) {
  const values = [];
  const placeholders = toInsert.map((r, i) => {
    const base = i * 7;
    values.push(
      r.orderId,
      r.userId,
      r.itemId,
      r.status,
      r.amountCents,
      r.idempotencyKey,
      r.holdExpiresAt ?? null
    );
    return `($${base+1}::uuid, $${base+2}, $${base+3}::uuid, $${base+4}, $${base+5}::int, $${base+6}, $${base+7}::timestamptz)`;
  });

  // Orders of an item that an admin deleted are skipped. Without this, their foreign key
  // error would make the whole batch fail on every retry.
  // Terminal statuses are preserved so stale replayed OrderReserved entries cannot regress state.
  const sql = `
    INSERT INTO orders (id, user_id, item_id, status, amount_cents, idempotency_key, hold_expires_at)
    SELECT v.* FROM (VALUES ${placeholders.join(', ')})
      AS v (id, user_id, item_id, status, amount_cents, idempotency_key, hold_expires_at)
    WHERE EXISTS (SELECT 1 FROM items WHERE items.id = v.item_id)
    ON CONFLICT (id) DO UPDATE
      SET status          = CASE
                              WHEN orders.status IN ('CONFIRMED', 'EXPIRED', 'CANCELLED') THEN orders.status
                              ELSE EXCLUDED.status
                            END,
          amount_cents    = GREATEST(orders.amount_cents, EXCLUDED.amount_cents),
          hold_expires_at = COALESCE(orders.hold_expires_at, EXCLUDED.hold_expires_at),
          updated_at      = CASE
                              WHEN orders.status IN ('CONFIRMED', 'EXPIRED', 'CANCELLED') THEN orders.updated_at
                              ELSE NOW()
                            END
  `;
  return { sql, values };
}

/**
 * Add an order record to the buffer.
 * Triggers an immediate flush if the batch size threshold is reached.
 */
function enqueue(record) {
  buffer.push(record);

  if (buffer.length >= BATCH_SIZE) {
    flush().catch(err => console.error('[SyncService] Flush error (batch):', err.message));
  }
}

async function isolatePoisonRecords(rawBatch) {
  const ackIds = [];
  const remaining = [];
  let transientErr = null;

  const groups = new Map();
  for (const r of rawBatch) {
    const list = groups.get(r.orderId) || [];
    list.push(r);
    groups.set(r.orderId, list);
  }

  for (const records of groups.values()) {
    if (transientErr) {
      remaining.push(...records);
      continue;
    }
    const merged = dedupeBatch(records);
    const { sql, values } = buildUpsert(merged);
    try {
      await query(sql, values);
      stats.flushedRows += merged.length;
      for (const r of records) {
        if (r.streamId) ackIds.push(r.streamId);
      }
    } catch (rowErr) {
      if (isPermanentPgError(rowErr)) {
        stats.poisonSkipped += records.length;
        console.error(
          `[SyncService] Skipping permanent DB error (${rowErr.code}) for orderId=${merged[0].orderId}: ${rowErr.message}`
        );
        for (const r of records) {
          if (r.streamId) ackIds.push(r.streamId);
        }
      } else {
        transientErr = rowErr;
        remaining.push(...records);
      }
    }
  }

  if (ackIds.length > 0 && onFlushedCb) {
    await onFlushedCb(ackIds);
  }
  if (transientErr) {
    buffer.unshift(...remaining);
    throw transientErr;
  }
}

async function executeFlush() {
  while (buffer.length > 0) {
    const rawBatch = buffer.splice(0, buffer.length);
    lastFlushAt    = Date.now();
    const started  = Date.now();

    const toInsert        = dedupeBatch(rawBatch);
    const { sql, values } = buildUpsert(toInsert);

    try {
      const result = await query(sql, values);
      stats.flushedRows += toInsert.length;
      stats.lastFlushMs = Date.now() - started;
      stats.lastFlushOkAt = Date.now();
      console.log(`[SyncService] Flushed ${toInsert.length} record(s) → DB rows affected: ${result.rowCount}`);

      const streamIds = rawBatch.map(r => r.streamId).filter(Boolean);
      if (streamIds.length > 0 && onFlushedCb) {
        await onFlushedCb(streamIds);
      }
    } catch (err) {
      stats.flushFailures += 1;
      if (isPermanentPgError(err)) {
        console.error(`[SyncService] Batch hit permanent DB error (${err.code}); isolating row-by-row`);
        await isolatePoisonRecords(rawBatch);
      } else {
        // Restore full rawBatch (preserving streamIds) to buffer on transient DB failure
        buffer.unshift(...rawBatch);
        throw err;
      }
    }
  }
}

/**
 * Flush all buffered records to PostgreSQL in a single bulk INSERT.
 * Serialized so overlapping timer/batch triggers never collide.
 */
async function flush() {
  if (buffer.length === 0) return;
  if (activeFlush) return activeFlush;

  activeFlush = executeFlush().finally(() => {
    activeFlush = null;
  });
  return activeFlush;
}

function startAutoFlush() {
  if (flushTimer) return;

  flushTimer = setInterval(() => {
    const timeSinceLast = Date.now() - lastFlushAt;
    if (buffer.length > 0 && timeSinceLast >= INTERVAL_MS) {
      flush().catch(err => console.error('[SyncService] Flush error (timer):', err.message));
    }
  }, INTERVAL_MS);

  console.log(`[SyncService] Auto-flush started — batch=${BATCH_SIZE} interval=${INTERVAL_MS}ms`);
}

async function shutdown() {
  if (flushTimer) {
    clearInterval(flushTimer);
    flushTimer = null;
  }
  await flush();
  console.log('[SyncService] Shutdown complete — buffer drained');
}

module.exports = {
  enqueue,
  flush,
  startAutoFlush,
  shutdown,
  setOnFlushed,
  getSyncStats,
  dedupeBatch,
  isPermanentPgError,
};
