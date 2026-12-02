const { getRedisClient } = require('../config/redis');

const STREAM_KEY    = 'orders:stream';
const GROUP_NAME    = 'orderProcessors';

/**
 * Create the consumer group on startup if it doesn't already exist.
 * Uses $ so the group only reads NEW messages (not backlog).
 */
async function initStream() {
  const redis = getRedisClient();
  try {
    await redis.xgroup('CREATE', STREAM_KEY, GROUP_NAME, '$', 'MKSTREAM');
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

