import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
import type { Db } from './db/index.js';
import { errorHandler } from './lib/http.js';
import { requireAuth } from './middleware/auth.js';
import { authRouter } from './routes/auth.js';
import { incidentsRouter } from './routes/incidents.js';
import { teamsRouter } from './routes/teams.js';

export interface AppDeps {
  db: Db;
  jwtSecret: string;
  webOrigin?: string;
}

export function createApp({ db, jwtSecret, webOrigin }: AppDeps) {
  const app = express();
  app.use(helmet());
  app.use(cors({ origin: webOrigin ?? true }));
  app.use(express.json({ limit: '100kb' }));

  app.get('/api/health', (_req, res) => res.json({ ok: true }));
  app.use('/api/auth', authRouter(db, jwtSecret));

  const authed = requireAuth(jwtSecret);
  app.use('/api/teams', authed, teamsRouter(db));
  app.use('/api', authed, incidentsRouter(db));

  app.use('/api', (_req, res) => res.status(404).json({ error: 'Not found' }));
  app.use(errorHandler);
  return app;
}
