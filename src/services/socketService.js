/**
 * socketService.js
 *
 * Owns the Socket.io server instance and the Redis Pub/Sub subscriber
 * that bridges incoming order:events channel messages to WebSocket rooms.
 */

const { Server }                   = require('socket.io');
const { createAdapter }            = require('@socket.io/redis-adapter');
const { getRedisClient }           = require('../config/redis');
const { verifyJwt, extractBearer } = require('../middleware/auth');
const {
  getMetricsHistory,
  getMetricsWindow,
  getLiveInventorySnapshot,
}                                  = require('./metricsService');
const env                          = require('../config/env');

function initSocket(httpServer) {
  const pubClient = getRedisClient();
  const subClient = pubClient.duplicate();

  const io = new Server(httpServer, {
    cors:       { origin: '*' },
    transports: ['websocket', 'polling'],
  });

  io.adapter(createAdapter(pubClient, subClient));

  io.use((socket, next) => {
    const token =
      (typeof socket.handshake.auth?.token === 'string' && socket.handshake.auth.token) ||
      extractBearer(socket.handshake.headers?.authorization);

    if (token) {
      const payload = verifyJwt(token, env.JWT_SECRET);
      const sub     = payload?.sub || payload?.userId;
      if (!sub || typeof sub !== 'string') {
        return next(new Error('Unauthorized'));
      }
      socket.userId = sub.slice(0, 64);
      return next();
    }

    if (!env.JWT_SECRET && env.NODE_ENV !== 'production') {
      const devId = socket.handshake.auth?.userId || socket.handshake.headers['x-dev-user-id'];
      socket.userId = typeof devId === 'string' && devId ? devId.slice(0, 64) : null;
      return next();
    }

    return next(new Error('Unauthorized'));
  });

  io.on('connection', (socket) => {
    console.log(`[Socket] Client connected: ${socket.id}`);

    socket.on('subscribe', (data) => {
      const requestedId = data && typeof data.userId === 'string' ? data.userId : null;
      const targetId    = socket.userId || requestedId;

      if (!targetId) {
        socket.emit('error', { message: 'Missing or invalid userId' });
        return;
      }

      const room = `room:user_${targetId}`;
      socket.join(room);
      console.log(`[Socket] ${socket.id} joined ${room}`);
      socket.emit('subscribed', { room });
    });

    socket.on('disconnect', () => {
      console.log(`[Socket] Client disconnected: ${socket.id}`);
    });
  });

  subClient.subscribe('order:events', (err) => {
    if (err) console.error('[Socket] Pub/Sub subscribe error:', err.message);
    else     console.log('[Socket] Subscribed to order:events channel');
  });

  subClient.on('message', (_channel, message) => {
    try {
      const payload = JSON.parse(message);
      const { type, userId, ...rest } = payload;

      if (!userId || !type) return;

      const room = `room:user_${userId}`;
      io.to(room).emit(type, rest);
      console.log(`[Socket] Emitted "${type}" to ${room}`);
    } catch (err) {
      console.error('[Socket] Failed to parse Pub/Sub message:', err.message);
    }
  });

  // Read-only live dashboard namespace: 60s history on connect + 500ms ticks while clients are connected
  const dashNs = io.of('/dashboard');

  dashNs.on('connection', (socket) => {
    getMetricsHistory(60)
      .then((history) => socket.emit('history', history))
      .catch((err) => console.error('[Socket] Dashboard history error:', err.message));
  });

  const tickTimer = setInterval(async () => {
    if (dashNs.sockets.size === 0) return;
    try {
      const [traffic, snapshot] = await Promise.all([
        getMetricsWindow(3),
        getLiveInventorySnapshot(),
      ]);
      dashNs.local.emit('tick', { ...traffic, ...snapshot, ts: Date.now() });
    } catch (err) {
      console.error('[Socket] Dashboard tick error:', err.message);
    }
  }, 500);
  if (tickTimer.unref) tickTimer.unref();

  httpServer.once('close', () => {
    clearInterval(tickTimer);
    subClient.disconnect();
  });

  console.log('[Socket] Socket.io initialised with Redis Adapter');
  return io;
}

module.exports = { initSocket };
