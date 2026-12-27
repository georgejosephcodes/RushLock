/**
 * metricsService.js — Lightweight instance-local checkout telemetry.
 *
 * Tracks exact counts since this process started and a bounded ring buffer of
 * recent checkout durations for p50/p95/p99 calculation. Never fabricates values.
 */

const WINDOW_SIZE = 500;
const durations   = [];
let writeIdx      = 0;

const counters = {
  total:           0,
  reserved:        0,
  soldOut:         0,
  alreadyReserved: 0,
  rateLimited:     0,
  errors:          0,
};

function recordDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return;
  if (durations.length < WINDOW_SIZE) {
    durations.push(ms);
  } else {
    durations[writeIdx] = ms;
    writeIdx = (writeIdx + 1) % WINDOW_SIZE;
  }
}

function recordCheckout(outcome, durationMs) {
  counters.total++;
  if (outcome === 'reserved') counters.reserved++;
  else if (outcome === 'soldOut') counters.soldOut++;
  else if (outcome === 'alreadyReserved') counters.alreadyReserved++;
  else if (outcome === 'error') counters.errors++;
  recordDuration(durationMs);
}

function recordRateLimited() {
  counters.rateLimited++;
}

function percentile(sorted, p) {
  if (sorted.length === 0) return null;
  const idx = Math.ceil((p / 100) * sorted.length) - 1;
  return Math.round(sorted[Math.max(0, idx)] * 10) / 10;
}

function getCheckoutSnapshot() {
  const sorted = [...durations].sort((a, b) => a - b);
  return {
    scope: 'instance',
    ...counters,
    sampleCount: sorted.length,
    latencyMs: {
      p50: percentile(sorted, 50),
      p95: percentile(sorted, 95),
      p99: percentile(sorted, 99),
    },
  };
}

function resetMetrics() {
  durations.length = 0;
  writeIdx = 0;
  for (const key of Object.keys(counters)) counters[key] = 0;
}

module.exports = { recordCheckout, recordRateLimited, getCheckoutSnapshot, resetMetrics };

