import { sql } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from './app.js';
import { createDb } from './db/index.js';
import { runMigrations } from './db/migrate.js';

const url = process.env.TEST_DATABASE_URL ?? 'postgres://warroom:warroom@localhost:5432/warroom_test';
const { db, pool } = createDb(url);
const app = createApp({ db, jwtSecret: 'test-secret' });

async function signup(name: string, email: string) {
  const res = await request(app)
    .post('/api/auth/register')
    .send({ name, email, password: 'password123' })
    .expect(201);
  const me = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${res.body.token}`).expect(200);
  return { token: res.body.token as string, user: res.body.user, teamId: me.body.teams[0].id as string };
}

beforeAll(async () => {
  await runMigrations(url);
});

beforeEach(async () => {
  await db.execute(sql`TRUNCATE users, teams CASCADE`);
});

afterAll(async () => {
  await pool.end();
});

describe('auth', () => {
  it('registers, creates a personal team and logs in', async () => {
    const { teamId } = await signup('Pranati', 'p@example.com');
    expect(teamId).toBeTruthy();

    const login = await request(app)
      .post('/api/auth/login')
      .send({ email: 'P@Example.com', password: 'password123' })
      .expect(200);
    expect(login.body.user.email).toBe('p@example.com');
  });

  it('rejects duplicate emails and bad passwords', async () => {
    await signup('A', 'a@example.com');
    await request(app)
      .post('/api/auth/register')
      .send({ name: 'A2', email: 'a@example.com', password: 'password123' })
      .expect(409);
    await request(app).post('/api/auth/login').send({ email: 'a@example.com', password: 'wrong' }).expect(401);
  });

  it('validates input', async () => {
    const res = await request(app).post('/api/auth/register').send({ email: 'nope', password: 'x' }).expect(400);
    expect(res.body.issues.length).toBeGreaterThan(0);
  });

  it('requires a token for protected routes', async () => {
    await request(app).get('/api/auth/me').expect(401);
  });
});

describe('incidents', () => {
  it('declares an incident and records it on the timeline', async () => {
    const { token, teamId, user } = await signup('A', 'a@example.com');
    const auth = { Authorization: `Bearer ${token}` };

    const created = await request(app)
      .post(`/api/teams/${teamId}/incidents`)
      .set(auth)
      .send({ title: 'Payments API returning 500s', severity: 'sev1' })
      .expect(201);
    expect(created.body.incident.status).toBe('investigating');
    expect(created.body.incident.commanderId).toBe(user.id);

    const detail = await request(app).get(`/api/incidents/${created.body.incident.id}`).set(auth).expect(200);
    expect(detail.body.events).toHaveLength(1);
    expect(detail.body.events[0].kind).toBe('declared');
  });

  it('logs status and severity changes and sets resolvedAt', async () => {
    const { token, teamId } = await signup('A', 'a@example.com');
    const auth = { Authorization: `Bearer ${token}` };
    const { body } = await request(app)
      .post(`/api/teams/${teamId}/incidents`)
      .set(auth)
      .send({ title: 'Checkout latency', severity: 'sev3' });
    const id = body.incident.id;

    await request(app).patch(`/api/incidents/${id}`).set(auth).send({ severity: 'sev2', status: 'identified' }).expect(200);
    const resolved = await request(app).patch(`/api/incidents/${id}`).set(auth).send({ status: 'resolved' }).expect(200);
    expect(resolved.body.incident.resolvedAt).toBeTruthy();

    await request(app).post(`/api/incidents/${id}/events`).set(auth).send({ body: 'Rolled back v2.3' }).expect(201);

    const detail = await request(app).get(`/api/incidents/${id}`).set(auth);
    expect(detail.body.events.map((e: { kind: string }) => e.kind)).toEqual([
      'declared',
      'status_changed',
      'severity_changed',
      'status_changed',
      'note',
    ]);

    const open = await request(app).get(`/api/teams/${teamId}/incidents`).set(auth);
    expect(open.body.incidents).toHaveLength(0);
    const all = await request(app).get(`/api/teams/${teamId}/incidents?status=all`).set(auth);
    expect(all.body.incidents).toHaveLength(1);
  });

  it("hides other teams' incidents", async () => {
    const a = await signup('A', 'a@example.com');
    const b = await signup('B', 'b@example.com');
    const { body } = await request(app)
      .post(`/api/teams/${a.teamId}/incidents`)
      .set('Authorization', `Bearer ${a.token}`)
      .send({ title: 'Secret outage', severity: 'sev2' });

    await request(app).get(`/api/incidents/${body.incident.id}`).set('Authorization', `Bearer ${b.token}`).expect(404);
    await request(app).get(`/api/teams/${a.teamId}/incidents`).set('Authorization', `Bearer ${b.token}`).expect(404);
  });

  it('lets admins add teammates who can then see incidents', async () => {
    const a = await signup('A', 'a@example.com');
    const b = await signup('B', 'b@example.com');
    await request(app)
      .post(`/api/teams/${a.teamId}/members`)
      .set('Authorization', `Bearer ${a.token}`)
      .send({ email: 'b@example.com' })
      .expect(201);
    await request(app)
      .post(`/api/teams/${a.teamId}/members`)
      .set('Authorization', `Bearer ${b.token}`)
      .send({ email: 'a@example.com' })
      .expect(403);
    await request(app).get(`/api/teams/${a.teamId}/incidents`).set('Authorization', `Bearer ${b.token}`).expect(200);
  });
});
