import { createServer } from 'node:http';
import { createApp } from './app.js';
import type { Db } from './db/index.js';
import { noopBroadcaster, type Broadcaster } from './realtime/broadcaster.js';
import { registerChat } from './realtime/chat.js';
import { registerDocSync } from './realtime/docSync.js';
import { DocStore } from './realtime/docs.js';
import { attachRealtime } from './realtime/socket.js';

/** Builds the HTTP server with the REST API and the realtime layer on one port. */
export function createWarRoomServer(deps: { db: Db; jwtSecret: string; webOrigin?: string; persistDelayMs?: number }) {
  // The app is created before Socket.io exists, so it gets a broadcaster that
  // forwards to the real one once it's attached.
  let target: Broadcaster = noopBroadcaster;
  const broadcaster: Broadcaster = { toIncident: (...args) => target.toIncident(...args) };

  const app = createApp({ ...deps, broadcaster });
  // Socket.io wraps the existing request listener and only intercepts its own path.
  const httpServer = createServer(app);
  const realtime = attachRealtime(httpServer, deps);
  target = realtime.broadcaster;

  const docs = new DocStore(deps.db, broadcaster, deps.persistDelayMs);
  registerChat(realtime, deps.db);
  registerDocSync(realtime, docs);

  return { httpServer, app, docs, ...realtime };
}
