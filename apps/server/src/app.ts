import cors from 'cors';
import express from 'express';
import path from 'node:path';
import helmet from 'helmet';
import type { Db } from './db/index.js';
import type { DraftModel } from './ai/models.js';
import type { Broadcaster } from './realtime/broadcaster.js';
import type { Cluster } from './realtime/cluster.js';
import type { DocStore } from './realtime/docs.js';
import { sql } from 'drizzle-orm';
import { postmortemsRouter } from './routes/postmortems.js';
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
  /** In production the API also serves the built web app from here. */
  staticDir?: string;
  broadcaster?: Broadcaster;
  /** Needed for postmortems, which read notes from and write into the shared doc. */
  docs?: DocStore;
  draftModel?: DraftModel;
  cluster?: Cluster;
}

export function createApp({ db, jwtSecret, webOrigin, staticDir, broadcaster, docs, draftModel, cluster }: AppDeps) {
  const app = express();
  app.set('trust proxy', 1); // behind nginx / a platform load balancer
  app.use(helmet());
  app.use(cors({ origin: webOrigin ?? true }));
  app.use(express.json({ limit: '100kb' }));

  // Used by load balancers and the container healthcheck: 503 if a dependency is down
  app.get('/api/health', async (_req, res) => {
    const [database, redis] = await Promise.all([
      db.execute(sql`select 1`).then(() => true, () => false),
      cluster ? cluster.ping() : Promise.resolve(true),
    ]);
    const ok = database && redis;
    res.status(ok ? 200 : 503).json({ ok, database, redis, instance: process.env.INSTANCE_NAME ?? cluster?.nodeId.slice(0, 8) });
  });
  app.use('/api/auth', authRouter(db, jwtSecret));
  app.use('/api/public', publicRouter(db));

  const authed = requireAuth(jwtSecret);
  app.use('/api/teams', authed, teamsRouter(db));
  app.use('/api', authed, incidentsRouter(db, broadcaster));
  app.use('/api', authed, chatRouter(db, broadcaster));
  app.use('/api', authed, statusRouter(db, broadcaster));
  if (docs && draftModel) app.use('/api', authed, postmortemsRouter(db, docs, draftModel, broadcaster, cluster));

  app.use('/api', (_req, res) => res.status(404).json({ error: 'Not found' }));

  if (staticDir) {
    // Hashed asset files can be cached forever; index.html must always be fresh
    app.use(express.static(staticDir, { index: false, maxAge: '1y', immutable: true }));
    app.get(/^(?!\/api\/).*/, (_req, res) => {
      res.set('Cache-Control', 'no-cache');
      res.sendFile(path.join(staticDir, 'index.html'));
    });
  }
  app.use(errorHandler);
  return app;
}
