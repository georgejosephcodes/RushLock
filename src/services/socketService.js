/**
 * socketService.js
 *
 * Owns the Socket.io server instance and the Redis Pub/Sub subscriber
 * that bridges incoming order:events channel messages to WebSocket rooms.
 */

const { Server }         = require('socket.io');
const { createAdapter }  = require('@socket.io/redis-adapter');
const { getRedisClient } = require('../config/redis');

let io = null;

function initSocket(httpServer) {
  const pubClient = getRedisClient();
  const subClient = pubClient.duplicate();

  io = new Server(httpServer, {
    cors:       { origin: '*' },
    transports: ['websocket', 'polling'],
  });

  io.adapter(createAdapter(pubClient, subClient));

  io.use((socket, next) => {
    const devId = socket.handshake.auth?.userId || socket.handshake.headers['x-dev-user-id'];
    socket.userId = typeof devId === 'string' && devId ? devId : null;
    next();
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

  console.log('[Socket] Socket.io initialised with Redis Adapter');
  return io;
}

function emitToUser(userId, event, data) {
  if (!io) {
    console.warn('[Socket] emitToUser called before initSocket()');
    return;
  }
  io.to(`room:user_${userId}`).emit(event, data);
}

module.exports = { initSocket, emitToUser };
