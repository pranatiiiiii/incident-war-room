import { createApp } from './app.js';
import { createDb } from './db/index.js';

function required(name: string) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set. Copy .env.example to .env.`);
  return value;
}

const { db } = createDb(required('DATABASE_URL'));
const app = createApp({
  db,
  jwtSecret: required('JWT_SECRET'),
  webOrigin: process.env.WEB_ORIGIN,
});

const port = Number(process.env.PORT ?? 4000);
app.listen(port, () => console.log(`API listening on http://localhost:${port}`));
