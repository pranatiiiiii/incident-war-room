import { createDb } from './db/index.js';
import { runMigrations } from './db/migrate.js';
import { createRedisInfra } from './realtime/cluster.js';
import { createWarRoomServer } from './server.js';

function required(name: string) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set. Copy .env.example to .env.`);
  return value;
}

const databaseUrl = required('DATABASE_URL');
if (process.env.RUN_MIGRATIONS === 'true') {
  await runMigrations(databaseUrl);
  console.log('Migrations applied');
}

const { db, pool } = createDb(databaseUrl);
// REDIS_URL turns on multi-instance mode: shared Socket.io rooms, doc relay, locks.
const redis = process.env.REDIS_URL ? await createRedisInfra(process.env.REDIS_URL) : null;

const { httpServer, docs, io, cluster } = createWarRoomServer({
  db,
  jwtSecret: required('JWT_SECRET'),
  webOrigin: process.env.WEB_ORIGIN,
  staticDir: process.env.STATIC_DIR,
  adapter: redis?.adapter,
  cluster: redis?.cluster,
});

const port = Number(process.env.PORT ?? 4000);
httpServer.listen(port, () =>
  console.log(`API and realtime listening on :${port} (${redis ? 'multi-instance via Redis' : 'single instance'})`),
);

// Graceful shutdown for deploys: stop taking connections, save open docs, then exit.
let shuttingDown = false;
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`${signal} received, shutting down`);
    const force = setTimeout(() => process.exit(1), 10_000);
    force.unref();
    try {
      // Clients reconnect to another instance and resync their docs
      io.disconnectSockets(true);
      await new Promise((r) => setTimeout(r, 200)); // let leave/presence messages go out
      await docs.flushAll();
      io.close();
      await cluster.close();
      await pool.end();
    } catch (err) {
      console.error(err);
    }
    process.exit(0);
  });
}
