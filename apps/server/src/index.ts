import { createDb } from './db/index.js';
import { createWarRoomServer } from './server.js';

function required(name: string) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set. Copy .env.example to .env.`);
  return value;
}

const { db } = createDb(required('DATABASE_URL'));
const { httpServer } = createWarRoomServer({
  db,
  jwtSecret: required('JWT_SECRET'),
  webOrigin: process.env.WEB_ORIGIN,
});

const port = Number(process.env.PORT ?? 4000);
httpServer.listen(port, () => console.log(`API and realtime listening on http://localhost:${port}`));
