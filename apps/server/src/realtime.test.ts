import type { AddressInfo } from 'node:net';
import { sql } from 'drizzle-orm';
import { io as connect, type Socket } from 'socket.io-client';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createDb } from './db/index.js';
import { runMigrations } from './db/migrate.js';
import { createWarRoomServer } from './server.js';

const url = process.env.TEST_DATABASE_URL ?? 'postgres://warroom:warroom@localhost:5432/warroom_test';
const { db, pool } = createDb(url);
const server = createWarRoomServer({ db, jwtSecret: 'test-secret' });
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

async function signup(name: string, email: string) {
  const res = await request(server.app).post('/api/auth/register').send({ name, email, password: 'password123' });
  const me = await request(server.app).get('/api/auth/me').set('Authorization', `Bearer ${res.body.token}`);
  return { token: res.body.token as string, user: res.body.user, teamId: me.body.teams[0].id as string };
}

function socketFor(token: string | undefined): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const s = connect(baseUrl, { path: '/api/socket.io', auth: token ? { token } : {}, transports: ['websocket'], forceNew: true });
    sockets.push(s);
    s.on('connect', () => resolve(s));
    s.on('connect_error', reject);
  });
}

const join = (s: Socket, incidentId: string) =>
  s.emitWithAck('incident:join', incidentId) as Promise<{ ok: boolean; data?: any; error?: string }>;

const next = <T = any>(s: Socket, event: string) => new Promise<T>((resolve) => s.once(event, resolve));

/** Two teammates (owner A, member B) and an open incident. */
async function setupRoom() {
  const a = await signup('Asha', 'a@example.com');
  const b = await signup('Bilal', 'b@example.com');
  await request(server.app)
    .post(`/api/teams/${a.teamId}/members`)
    .set('Authorization', `Bearer ${a.token}`)
    .send({ email: 'b@example.com' });
  const { body } = await request(server.app)
    .post(`/api/teams/${a.teamId}/incidents`)
    .set('Authorization', `Bearer ${a.token}`)
    .send({ title: 'Login outage', severity: 'sev1' });
  return { a, b, incidentId: body.incident.id as string };
}

describe('realtime', () => {
  it('rejects connections without a valid token', async () => {
    await expect(socketFor(undefined)).rejects.toThrow('unauthorized');
    await expect(socketFor('not-a-jwt')).rejects.toThrow('unauthorized');
  });

  it("refuses to join another team's incident", async () => {
    const { incidentId } = await setupRoom();
    const outsider = await signup('Eve', 'eve@example.com');
    const s = await socketFor(outsider.token);
    expect(await join(s, incidentId)).toEqual({ ok: false, error: 'Incident not found' });
  });

  it('tracks presence across joins, tabs and disconnects', async () => {
    const { a, b, incidentId } = await setupRoom();
    const sa = await socketFor(a.token);
    expect((await join(sa, incidentId)).data.users.map((u: any) => u.name)).toEqual(['Asha']);

    const sb = await socketFor(b.token);
    const seenByA = next(sa, 'presence:update');
    await join(sb, incidentId);
    expect((await seenByA).users.map((u: any) => u.name)).toEqual(['Asha', 'Bilal']);

    // A second tab for Bilal, then closing one tab, keeps him present
    const sb2 = await socketFor(b.token);
    await join(sb2, incidentId);
    sb2.disconnect();
    await new Promise((r) => setTimeout(r, 100));
    expect((await server.presence.list(incidentId)).map((u) => u.name)).toEqual(['Asha', 'Bilal']);

    const afterLeave = next(sa, 'presence:update');
    sb.disconnect();
    expect((await afterLeave).users.map((u: any) => u.name)).toEqual(['Asha']);
  });

  it('pushes REST changes to everyone in the room', async () => {
    const { a, b, incidentId } = await setupRoom();
    const sb = await socketFor(b.token);
    await join(sb, incidentId);

    const updated = next(sb, 'incident:updated');
    const event = next(sb, 'timeline:event');
    await request(server.app)
      .patch(`/api/incidents/${incidentId}`)
      .set('Authorization', `Bearer ${a.token}`)
      .send({ status: 'identified' })
      .expect(200);

    expect((await updated).status).toBe('identified');
    expect(await event).toMatchObject({ kind: 'status_changed', author: { name: 'Asha' } });

    const note = next(sb, 'timeline:event');
    await request(server.app)
      .post(`/api/incidents/${incidentId}/events`)
      .set('Authorization', `Bearer ${a.token}`)
      .send({ body: 'Rolling back auth service' });
    expect((await note).body).toBe('Rolling back auth service');
  });

  it('delivers chat, keeps history and pins messages to the timeline', async () => {
    const { a, b, incidentId } = await setupRoom();
    const [sa, sb] = await Promise.all([socketFor(a.token), socketFor(b.token)]);
    await join(sa, incidentId);
    await join(sb, incidentId);

    const received = next(sb, 'chat:message');
    const ack = await sa.emitWithAck('chat:send', { incidentId, body: 'DB CPU at 98%' });
    expect(ack.ok).toBe(true);
    expect(await received).toMatchObject({ body: 'DB CPU at 98%', author: { name: 'Asha' } });

    expect((await sa.emitWithAck('chat:send', { incidentId, body: '   ' })).ok).toBe(false);

    const history = await request(server.app)
      .get(`/api/incidents/${incidentId}/messages`)
      .set('Authorization', `Bearer ${b.token}`)
      .expect(200);
    expect(history.body.messages.map((m: any) => m.body)).toEqual(['DB CPU at 98%']);

    const pinnedEvent = next(sa, 'timeline:event');
    await request(server.app)
      .post(`/api/incidents/${incidentId}/messages/${ack.data.id}/pin`)
      .set('Authorization', `Bearer ${b.token}`)
      .expect(201);
    expect(await pinnedEvent).toMatchObject({ kind: 'chat_pinned', body: 'DB CPU at 98%' });

    await request(server.app)
      .post(`/api/incidents/${incidentId}/messages/${ack.data.id}/pin`)
      .set('Authorization', `Bearer ${b.token}`)
      .expect(409);
  });

  it('only lets sockets that joined the room send chat there', async () => {
    const { a, incidentId } = await setupRoom();
    const sa = await socketFor(a.token);
    const ack = await sa.emitWithAck('chat:send', { incidentId, body: 'hello' });
    expect(ack).toEqual({ ok: false, error: 'Join the incident first' });
  });
});
