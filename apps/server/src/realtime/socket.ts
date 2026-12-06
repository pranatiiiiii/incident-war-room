import type { Server as HttpServer } from 'node:http';
import jwt from 'jsonwebtoken';
import { Server, type Socket } from 'socket.io';
import { z } from 'zod';
import type { Db } from '../db/index.js';
import { loadIncidentForUser } from '../lib/access.js';
import type { AuthUser } from '../middleware/auth.js';
import { roomFor, type Broadcaster, type ServerToClientEvents } from './broadcaster.js';
import { PresenceTracker } from './presence.js';

export type Ack = (res: { ok: true; data?: unknown } | { ok: false; error: string }) => void;

export interface ClientToServerEvents {
  'incident:join': (incidentId: string, ack: Ack) => void;
  'incident:leave': (incidentId: string) => void;
  'chat:send': (payload: { incidentId: string; body: string }, ack: Ack) => void;
  'doc:sync': (incidentId: string, stateVector: Uint8Array, ack: Ack) => void;
  'doc:update': (incidentId: string, update: Uint8Array, ack?: Ack) => void;
}

interface SocketData {
  user: AuthUser;
  rooms: Set<string>;
}

export type WarRoomServer = Server<ClientToServerEvents, ServerToClientEvents, Record<string, never>, SocketData>;
export type WarRoomSocket = Socket<ClientToServerEvents, ServerToClientEvents, Record<string, never>, SocketData>;

/** Extra socket handlers (e.g. chat) register through this hook. */
export type SocketHandler = (socket: WarRoomSocket, ctx: { joined: (incidentId: string) => boolean }) => void;

const uuid = z.string().uuid();

export function attachRealtime(
  httpServer: HttpServer,
  { db, jwtSecret, webOrigin }: { db: Db; jwtSecret: string; webOrigin?: string },
) {
  const io: WarRoomServer = new Server(httpServer, {
    path: '/api/socket.io',
    cors: { origin: webOrigin ?? true },
  });
  const presence = new PresenceTracker();
  const handlers: SocketHandler[] = [];

  // Authenticate the handshake with the same JWT the REST API uses.
  io.use((socket, next) => {
    const token = socket.handshake.auth?.token;
    if (typeof token !== 'string') return next(new Error('unauthorized'));
    try {
      const payload = jwt.verify(token, jwtSecret) as jwt.JwtPayload;
      socket.data.user = { id: payload.sub!, email: payload.email, name: payload.name };
      socket.data.rooms = new Set();
      next();
    } catch {
      next(new Error('unauthorized'));
    }
  });

  const broadcastPresence = (incidentId: string) =>
    io.to(roomFor(incidentId)).emit('presence:update', { incidentId, users: presence.list(incidentId) });

  const leave = (socket: WarRoomSocket, incidentId: string) => {
    if (!socket.data.rooms.delete(incidentId)) return;
    socket.leave(roomFor(incidentId));
    if (presence.leave(incidentId, socket.data.user.id, socket.id)) broadcastPresence(incidentId);
  };

  io.on('connection', (socket) => {
    const { user } = socket.data;

    socket.on('incident:join', async (incidentId, ack) => {
      const reply: Ack = typeof ack === 'function' ? ack : () => {};
      if (!uuid.safeParse(incidentId).success) return reply({ ok: false, error: 'Invalid incident id' });
      try {
        // Same membership rule as the REST API: non-members get "not found".
        await loadIncidentForUser(db, incidentId, user.id);
      } catch {
        return reply({ ok: false, error: 'Incident not found' });
      }
      socket.data.rooms.add(incidentId);
      await socket.join(roomFor(incidentId));
      presence.join(incidentId, { id: user.id, name: user.name }, socket.id);
      broadcastPresence(incidentId);
      reply({ ok: true, data: { users: presence.list(incidentId) } });
    });

    socket.on('incident:leave', (incidentId) => leave(socket, incidentId));

    socket.on('disconnect', () => {
      for (const incidentId of [...socket.data.rooms]) leave(socket, incidentId);
    });

    const ctx = { joined: (incidentId: string) => socket.data.rooms.has(incidentId) };
    for (const handler of handlers) handler(socket, ctx);
  });

  const broadcaster: Broadcaster = {
    toIncident: (incidentId, event, ...args) => {
      io.to(roomFor(incidentId)).emit(event, ...args);
    },
  };

  return { io, broadcaster, presence, addHandler: (h: SocketHandler) => handlers.push(h) };
}
