import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
import type { Db } from './db/index.js';
import type { Broadcaster } from './realtime/broadcaster.js';
import { errorHandler } from './lib/http.js';
import { requireAuth } from './middleware/auth.js';
import { authRouter } from './routes/auth.js';
import { chatRouter } from './routes/chat.js';
import { incidentsRouter } from './routes/incidents.js';
import { publicRouter, statusRouter } from './routes/status.js';
import { teamsRouter } from './routes/teams.js';

export interface AppDeps {
  db: Db;
  jwtSecret: string;
  webOrigin?: string;
  broadcaster?: Broadcaster;
}

export function createApp({ db, jwtSecret, webOrigin, broadcaster }: AppDeps) {
  const app = express();
  app.use(helmet());
  app.use(cors({ origin: webOrigin ?? true }));
  app.use(express.json({ limit: '100kb' }));

  app.get('/api/health', (_req, res) => res.json({ ok: true }));
  app.use('/api/auth', authRouter(db, jwtSecret));
  app.use('/api/public', publicRouter(db));

  const authed = requireAuth(jwtSecret);
  app.use('/api/teams', authed, teamsRouter(db));
  app.use('/api', authed, incidentsRouter(db, broadcaster));
  app.use('/api', authed, chatRouter(db, broadcaster));
  app.use('/api', authed, statusRouter(db, broadcaster));

  app.use('/api', (_req, res) => res.status(404).json({ error: 'Not found' }));
  app.use(errorHandler);
  return app;
}
