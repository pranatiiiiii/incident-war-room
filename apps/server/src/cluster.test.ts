import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { and, eq, sql } from 'drizzle-orm';
import { createClient } from 'redis';
import { io as connect, type Socket } from 'socket.io-client';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import type { DraftModel } from './ai/models.js';
import { createDb } from './db/index.js';
import { runMigrations } from './db/migrate.js';
import { incidentDocs, timelineEvents } from './db/schema.js';
import { createRedisInfra } from './realtime/cluster.js';
import { createWarRoomServer } from './server.js';

const url = process.env.TEST_DATABASE_URL ?? 'postgres://warroom:warroom@localhost:5432/warroom_test';
const redisUrl = process.env.TEST_REDIS_URL ?? 'redis://localhost:6379';

const redisAvailable = await (async () => {
  const c = createClient({ url: redisUrl, socket: { reconnectStrategy: false, connectTimeout: 1000 } });
  c.on('error', () => {});
  try {
    await c.connect();
    await c.quit();
    return true;
  } catch {
    return false;
  }
})();

const { db, pool } = createDb(url);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const slowModel: DraftModel = {
  name: 'slow',
  usesAI: true,
  draft: async () => {
    await wait(300);
    return { title: 't', summary: [{ text: 's', cites: ['I1'] }], impact: [], timeline: [], rootCause: [], resolution: [], wentWell: [], wentWrong: [], actionItems: [] };
  },
};

type Node = Awaited<ReturnType<typeof startNode>>;
async function startNode(persistDelayMs = 50) {
  const infra = await createRedisInfra(redisUrl);
  const server = createWarRoomServer({ db, jwtSecret: 'test-secret', persistDelayMs, draftModel: slowModel, ...infra });
  await new Promise<void>((r) => server.httpServer.listen(0, r));
  const port = (server.httpServer.address() as AddressInfo).port;
  return { ...server, url: `http://localhost:${port}` };
}

describe.skipIf(!redisAvailable)('running several API instances', () => {
  let n1: Node;
  let n2: Node;
  const sockets: Socket[] = [];

  beforeAll(async () => {
    await runMigrations(url);
    n1 = await startNode();
    n2 = await startNode();
  });
  beforeEach(async () => {
    sockets.splice(0).forEach((s) => s.disconnect());
    await wait(100);
    // Let pending saves finish so they don't race the cleanup
    await Promise.all([n1.docs.flushAll(), n2.docs.flushAll()]);
    await db.execute(sql`TRUNCATE users, teams CASCADE`);
  });
  afterAll(async () => {
    sockets.forEach((s) => s.disconnect());
    await wait(100);
    await stopNode(n1);
    await stopNode(n2);
    await pool.end();
  });

  /** Same order as production shutdown: drop clients, save docs, then close Redis. */
  async function stopNode(n: Node) {
    n.io.disconnectSockets(true);
    await wait(100);
    await n.docs.flushAll();
    n.io.close();
    await n.cluster.close();
  }

  async function room() {
    const reg = (name: string, email: string) =>
      request(n1.app).post('/api/auth/register').send({ name, email, password: 'password123' });
    const a = (await reg('Asha', 'a@example.com')).body;
    const b = (await reg('Bilal', 'b@example.com')).body;
    const me = await request(n1.app).get('/api/auth/me').set('Authorization', `Bearer ${a.token}`);
    const teamId = me.body.teams[0].id;
    await request(n1.app).post(`/api/teams/${teamId}/members`).set('Authorization', `Bearer ${a.token}`).send({ email: 'b@example.com' });
    const { body } = await request(n1.app)
      .post(`/api/teams/${teamId}/incidents`)
      .set('Authorization', `Bearer ${a.token}`)
      .send({ title: 'Multi-node outage', severity: 'sev1' });
    return { a, b, incidentId: body.incident.id as string };
  }

  async function joinVia(node: Node, token: string, incidentId: string) {
    const s = connect(node.url, { path: '/api/socket.io', auth: { token }, transports: ['websocket'], forceNew: true });
    sockets.push(s);
    await new Promise<void>((resolve, reject) => {
      s.on('connect', () => resolve());
      s.on('connect_error', reject);
    });
    const res = await s.emitWithAck('incident:join', incidentId);
    if (!res.ok) throw new Error(res.error);
    return { s, users: res.data.users as { name: string }[] };
  }

  /** A Yjs client like the browser's, connected to one node. */
  async function docClient(node: Node, token: string, incidentId: string) {
    const { s } = await joinVia(node, token, incidentId);
    const doc = new Y.Doc();
    doc.on('update', (u: Uint8Array, origin: unknown) => origin !== 'remote' && s.emit('doc:update', incidentId, u));
    s.on('doc:update', (id: string, u: ArrayBuffer) => id === incidentId && Y.applyUpdate(doc, new Uint8Array(u), 'remote'));
    const res = await s.emitWithAck('doc:sync', incidentId, Y.encodeStateVector(doc));
    Y.applyUpdate(doc, new Uint8Array(res.data.update), 'remote');
    return doc;
  }

  const addTask = (doc: Y.Doc, title: string) => {
    const m = new Y.Map<unknown>();
    doc.transact(() => {
      m.set('id', randomUUID());
      m.set('title', new Y.Text(title));
      m.set('done', false);
      m.set('assigneeId', null);
      doc.getArray('tasks').push([m]);
    });
  };

  it('shares presence, timeline updates and chat across instances', async () => {
    const { a, b, incidentId } = await room();
    const ca = await joinVia(n1, a.token, incidentId);
    const presence = new Promise<any>((r) => ca.s.once('presence:update', r));
    const cb = await joinVia(n2, b.token, incidentId);
    expect(cb.users.map((u) => u.name)).toEqual(['Asha', 'Bilal']);
    expect((await presence).users.map((u: { name: string }) => u.name)).toEqual(['Asha', 'Bilal']);

    // A REST call handled by instance 1 reaches a client on instance 2
    const event = new Promise<any>((r) => cb.s.once('timeline:event', r));
    await request(n1.app).patch(`/api/incidents/${incidentId}`).set('Authorization', `Bearer ${a.token}`).send({ status: 'identified' });
    expect((await event).kind).toBe('status_changed');

    // Chat sent through instance 2 reaches a client on instance 1
    const chat = new Promise<any>((r) => ca.s.once('chat:message', r));
    await cb.s.emitWithAck('chat:send', { incidentId, body: 'hello from node 2' });
    expect((await chat).body).toBe('hello from node 2');

    // Leaving on one instance updates presence on the other
    const left = new Promise<any>((r) => ca.s.once('presence:update', r));
    cb.s.disconnect();
    expect((await left).users.map((u: { name: string }) => u.name)).toEqual(['Asha']);
  });

  it('keeps every instance’s copy of the doc in sync and saves once, without duplicate events', async () => {
    const { a, b, incidentId } = await room();
    const da = await docClient(n1, a.token, incidentId);
    const db2 = await docClient(n2, b.token, incidentId);

    addTask(da, 'Edited via node 1');
    addTask(db2, 'Edited via node 2');
    da.getText('notes').insert(0, 'notes from node 1');
    await wait(400);

    for (const d of [da, db2]) expect(d.getArray('tasks').length).toBe(2);
    // Both instances' server-side copies saw both edits
    for (const n of [n1, n2]) expect((await n.docs.get(incidentId)).doc.getArray('tasks').length).toBe(2);

    const [row] = await db.select().from(incidentDocs).where(eq(incidentDocs.incidentId, incidentId));
    const saved = new Y.Doc();
    Y.applyUpdate(saved, row.state);
    expect(saved.getArray('tasks').length).toBe(2);
    expect(saved.getText('notes').toString()).toBe('notes from node 1');

    const added = await db
      .select()
      .from(timelineEvents)
      .where(and(eq(timelineEvents.incidentId, incidentId), eq(timelineEvents.kind, 'task_added')));
    expect(added.map((e) => e.body).sort()).toEqual(['Task added: Edited via node 1', 'Task added: Edited via node 2']);
  });

  it('gives a newly joining instance the edits another instance has not saved yet', async () => {
    const { a, b, incidentId } = await room();
    const slowSaver = await startNode(60_000); // holds edits in memory for a minute
    try {
      const da = await docClient(slowSaver, a.token, incidentId);
      addTask(da, 'Unsaved so far');
      await wait(150);
      const [row] = await db.select().from(incidentDocs).where(eq(incidentDocs.incidentId, incidentId));
      expect(row).toBeUndefined(); // really not in Postgres yet

      // n2 has never loaded this doc; a client joining through it must still see the task
      const db2 = await docClient(n2, b.token, incidentId);
      await wait(300);
      expect(db2.getArray('tasks').length).toBe(1);
    } finally {
      await stopNode(slowSaver);
    }
  });

  it('allows one postmortem generation per incident across instances', async () => {
    const { a, incidentId } = await room();
    const auth = { Authorization: `Bearer ${a.token}` };
    const [r1, r2] = await Promise.all([
      request(n1.app).post(`/api/incidents/${incidentId}/postmortem/generate`).set(auth).send({}),
      wait(50).then(() => request(n2.app).post(`/api/incidents/${incidentId}/postmortem/generate`).set(auth).send({})),
    ]);
    expect([r1.status, r2.status].sort()).toEqual([201, 409]);
  });

  it('reports dependency health', async () => {
    const res = await request(n1.app).get('/api/health').expect(200);
    expect(res.body).toMatchObject({ ok: true, database: true, redis: true });
  });
});
