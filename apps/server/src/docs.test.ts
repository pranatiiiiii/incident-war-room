import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { eq, sql } from 'drizzle-orm';
import { io as connect, type Socket } from 'socket.io-client';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { createDb } from './db/index.js';
import { runMigrations } from './db/migrate.js';
import { incidentDocs, tasks, timelineEvents } from './db/schema.js';
import { noopBroadcaster } from './realtime/broadcaster.js';
import { DocStore } from './realtime/docs.js';
import { createWarRoomServer } from './server.js';

const url = process.env.TEST_DATABASE_URL ?? 'postgres://warroom:warroom@localhost:5432/warroom_test';
const { db, pool } = createDb(url);
const server = createWarRoomServer({ db, jwtSecret: 'test-secret', persistDelayMs: 30 });
let baseUrl = '';
const sockets: Socket[] = [];

beforeAll(async () => {
  await runMigrations(url);
  await new Promise<void>((resolve) => server.httpServer.listen(0, resolve));
  baseUrl = `http://localhost:${(server.httpServer.address() as AddressInfo).port}`;
});
beforeEach(async () => {
  await db.execute(sql`TRUNCATE users, teams CASCADE`);
});
afterEach(() => {
  sockets.splice(0).forEach((s) => s.disconnect());
});
afterAll(async () => {
  server.io.close();
  await pool.end();
});

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function signup(name: string, email: string) {
  const res = await request(server.app).post('/api/auth/register').send({ name, email, password: 'password123' });
  const me = await request(server.app).get('/api/auth/me').set('Authorization', `Bearer ${res.body.token}`);
  return { token: res.body.token as string, user: res.body.user, teamId: me.body.teams[0].id as string };
}

async function setupRoom() {
  const a = await signup('Asha', 'a@example.com');
  const b = await signup('Bilal', 'b@example.com');
  await request(server.app).post(`/api/teams/${a.teamId}/members`).set('Authorization', `Bearer ${a.token}`).send({ email: 'b@example.com' });
  const { body } = await request(server.app)
    .post(`/api/teams/${a.teamId}/incidents`)
    .set('Authorization', `Bearer ${a.token}`)
    .send({ title: 'Login outage', severity: 'sev1' });
  return { a, b, incidentId: body.incident.id as string };
}

/** A minimal client that mirrors what the web app does. */
async function client(token: string, incidentId: string) {
  const socket = connect(baseUrl, { path: '/api/socket.io', auth: { token }, transports: ['websocket'], forceNew: true });
  sockets.push(socket);
  await new Promise<void>((resolve, reject) => {
    socket.on('connect', () => resolve());
    socket.on('connect_error', reject);
  });
  const joined = await socket.emitWithAck('incident:join', incidentId);
  if (!joined.ok) throw new Error(joined.error);

  const doc = new Y.Doc();
  let online = true;
  doc.on('update', (update: Uint8Array, origin: unknown) => {
    if (origin !== 'remote' && online) socket.emit('doc:update', incidentId, update);
  });
  socket.on('doc:update', (id: string, update: ArrayBuffer) => {
    if (id === incidentId && online) Y.applyUpdate(doc, new Uint8Array(update), 'remote');
  });

  async function sync() {
    const res = await socket.emitWithAck('doc:sync', incidentId, Y.encodeStateVector(doc));
    if (!res.ok) throw new Error(res.error);
    Y.applyUpdate(doc, new Uint8Array(res.data.update), 'remote');
    const missing = Y.encodeStateAsUpdate(doc, new Uint8Array(res.data.stateVector));
    await socket.emitWithAck('doc:update', incidentId, missing);
  }
  await sync();

  return {
    doc,
    socket,
    sync,
    goOffline: () => (online = false),
    goOnline: async () => {
      online = true;
      await sync();
    },
  };
}

function addTask(doc: Y.Doc, title: string) {
  const map = new Y.Map();
  const id = randomUUID();
  doc.transact(() => {
    map.set('id', id);
    map.set('title', new Y.Text(title));
    map.set('done', false);
    map.set('assigneeId', null);
    doc.getArray('tasks').push([map]);
  });
  return id;
}

const taskMap = (doc: Y.Doc, i = 0) => doc.getArray<Y.Map<unknown>>('tasks').get(i);
const title = (doc: Y.Doc, i = 0) => (taskMap(doc, i).get('title') as Y.Text).toString();

describe('collaborative doc', () => {
  it('relays edits live between clients', async () => {
    const { a, b, incidentId } = await setupRoom();
    const ca = await client(a.token, incidentId);
    const cb = await client(b.token, incidentId);
    addTask(ca.doc, 'Check DB connections');
    ca.doc.getText('notes').insert(0, 'Suspect connection pool.');
    await wait(100);
    expect(title(cb.doc)).toBe('Check DB connections');
    expect(cb.doc.getText('notes').toString()).toBe('Suspect connection pool.');
  });

  it('merges concurrent offline edits to the same task without losing either', async () => {
    const { a, b, incidentId } = await setupRoom();
    const ca = await client(a.token, incidentId);
    const cb = await client(b.token, incidentId);
    addTask(ca.doc, 'Restart service');
    await wait(100);

    // Both lose connectivity and edit the same title and the same task
    ca.goOffline();
    cb.goOffline();
    (taskMap(ca.doc).get('title') as Y.Text).insert(0, 'URGENT: ');
    (taskMap(cb.doc).get('title') as Y.Text).insert('Restart service'.length, ' on payments-1');
    taskMap(cb.doc).set('done', true);
    addTask(ca.doc, 'Page DB on-call');

    await ca.goOnline();
    await cb.goOnline();
    await ca.sync();
    await wait(100);

    expect(title(ca.doc)).toBe('URGENT: Restart service on payments-1');
    expect(title(cb.doc)).toBe(title(ca.doc));
    expect(taskMap(ca.doc).get('done')).toBe(true);
    expect(ca.doc.getArray('tasks').length).toBe(2);
    expect(cb.doc.getArray('tasks').length).toBe(2);
  });

  it('persists to Postgres, projects tasks and logs checklist events with authors', async () => {
    const { a, b, incidentId } = await setupRoom();
    const ca = await client(a.token, incidentId);
    const cb = await client(b.token, incidentId);

    const timelineSeen: string[] = [];
    ca.socket.on('timeline:event', (e: { body: string }) => timelineSeen.push(e.body));

    addTask(ca.doc, 'Roll back v2.3');
    await wait(150);
    taskMap(cb.doc).set('done', true);
    taskMap(cb.doc).set('assigneeId', b.user.id);
    addTask(cb.doc, 'Bogus assignee is dropped');
    taskMap(cb.doc, 1).set('assigneeId', randomUUID());
    ca.doc.getText('notes').insert(0, 'Root cause: bad config push');
    await wait(150);

    const rows = await db.select().from(tasks).where(eq(tasks.incidentId, incidentId));
    rows.sort((x, y) => x.position - y.position);
    expect(rows).toMatchObject([
      { title: 'Roll back v2.3', done: true, assigneeId: b.user.id },
      { title: 'Bogus assignee is dropped', assigneeId: null },
    ]);

    const events = await db.select().from(timelineEvents).where(eq(timelineEvents.incidentId, incidentId));
    const added = events.find((e) => e.kind === 'task_added');
    const completed = events.find((e) => e.kind === 'task_completed');
    expect(added?.authorId).toBe(a.user.id);
    expect(completed?.authorId).toBe(b.user.id);
    expect(timelineSeen.sort()).toEqual([
      'Task added: Bogus assignee is dropped',
      'Task added: Roll back v2.3',
      'Task completed: Roll back v2.3',
    ]);

    // Everyone leaves -> doc is saved and unloaded; a fresh client gets it from the database
    ca.socket.disconnect();
    cb.socket.disconnect();
    await wait(150);
    expect(server.docs.isLoaded(incidentId)).toBe(false);

    const cc = await client(a.token, incidentId);
    expect(title(cc.doc)).toBe('Roll back v2.3');
    expect(cc.doc.getText('notes').toString()).toBe('Root cause: bad config push');
  });

  it('credits creation and completion to different people within one save window', async () => {
    const { a, b, incidentId } = await setupRoom();
    const ca = await client(a.token, incidentId);
    const cb = await client(b.token, incidentId);
    addTask(ca.doc, 'Flush CDN cache');
    await wait(10); // well inside the save debounce
    taskMap(cb.doc).set('done', true);
    await wait(200);

    const events = await db.select().from(timelineEvents).where(eq(timelineEvents.incidentId, incidentId));
    const byKind = Object.fromEntries(events.filter((e) => e.kind.startsWith('task_')).map((e) => [e.kind, e.authorId]));
    expect(byKind).toEqual({ task_added: a.user.id, task_completed: b.user.id });
  });

  it('saves during continuous typing instead of waiting for a pause', async () => {
    const { a, incidentId } = await setupRoom();
    const store = new DocStore(db, noopBroadcaster, 100, 300);
    const local = new Y.Doc();
    local.on('update', (u: Uint8Array) => store.applyUpdate(incidentId, u, a.user.id));
    const notes = local.getText('notes');

    // A keystroke every 40ms keeps resetting the 100ms debounce
    for (let i = 0; i < 12; i++) {
      notes.insert(notes.length, 'x');
      await wait(40);
    }
    const [row] = await db.select().from(incidentDocs).where(eq(incidentDocs.incidentId, incidentId));
    expect(row).toBeDefined();
    await store.flushAll();
  });

  it('rejects sync from sockets outside the room and malformed updates', async () => {
    const { a, incidentId } = await setupRoom();
    const socket = connect(baseUrl, { path: '/api/socket.io', auth: { token: a.token }, transports: ['websocket'], forceNew: true });
    sockets.push(socket);
    await new Promise((r) => socket.on('connect', r));
    expect(await socket.emitWithAck('doc:sync', incidentId, new Uint8Array([0]))).toEqual({ ok: false, error: 'Join the incident first' });

    await socket.emitWithAck('incident:join', incidentId);
    const bad = await socket.emitWithAck('doc:update', incidentId, new Uint8Array([255, 1, 2, 3, 4]));
    expect(bad.ok).toBe(false);
    const notBinary = await socket.emitWithAck('doc:update', incidentId, 'hello');
    expect(notBinary).toEqual({ ok: false, error: 'Invalid update' });
  });
});
