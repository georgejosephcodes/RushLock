const { getRedisClient } = require('../config/redis');

const STREAM_KEY = 'orders:stream';
const GROUP_NAME = 'dbSyncers';

/**
 * Ensure the stream and dbSyncers consumer group exist on startup.
 * Uses '0' so entries written before dbSyncWorker boots are never skipped.
 */
async function initStream() {
  const redis = getRedisClient();
  try {
    await redis.xgroup('CREATE', STREAM_KEY, GROUP_NAME, '0', 'MKSTREAM');
    console.log(`[Stream] Consumer group "${GROUP_NAME}" created on "${STREAM_KEY}"`);
  } catch (err) {
    if (err.message.includes('BUSYGROUP')) {
      console.log(`[Stream] Consumer group "${GROUP_NAME}" already exists — OK`);
    } else {
      throw err;
    }
  }
}

module.exports = { initStream, STREAM_KEY, GROUP_NAME };

