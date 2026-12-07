import { eq, sql } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from './app.js';
import { createDb } from './db/index.js';
import { runMigrations } from './db/migrate.js';
import { incidents } from './db/schema.js';

const url = process.env.TEST_DATABASE_URL ?? 'postgres://warroom:warroom@localhost:5432/warroom_test';
const { db, pool } = createDb(url);
const app = createApp({ db, jwtSecret: 'test-secret' });

beforeAll(async () => {
  await runMigrations(url);
});
beforeEach(async () => {
  await db.execute(sql`TRUNCATE users, teams CASCADE`);
});
afterAll(async () => {
  await pool.end();
});

async function setup() {
  const reg = await request(app)
    .post('/api/auth/register')
    .send({ name: 'Asha Rao', email: 'asha@example.com', password: 'password123', teamName: 'Acme Payments' });
  const auth = { Authorization: `Bearer ${reg.body.token}` };
  const me = await request(app).get('/api/auth/me').set(auth);
  const team = me.body.teams[0];
  const { body } = await request(app)
    .post(`/api/teams/${team.id}/incidents`)
    .set(auth)
    .send({ title: 'pg-primary-3 connection pool exhausted', summary: 'Internal: bad config push by deploy bot', severity: 'sev1' });
  return { auth, slug: team.slug as string, incident: body.incident, user: reg.body.user };
}

const publicPage = (slug: string) => request(app).get(`/api/public/status/${slug}`);

describe('public status page', () => {
  it('shows all systems operational until something is published', async () => {
    const { slug } = await setup();
    const res = await publicPage(slug).expect(200);
    expect(res.body).toMatchObject({ team: { name: 'Acme Payments' }, overall: 'operational', active: [], recent: [] });
    expect(res.headers['cache-control']).toBe('public, max-age=0, s-maxage=15');
  });

  it('requires publishing before posting customer updates', async () => {
    const { auth, incident } = await setup();
    const res = await request(app)
      .post(`/api/incidents/${incident.id}/status-updates`)
      .set(auth)
      .send({ message: 'We are looking into it.' })
      .expect(400);
    expect(res.body.error).toMatch(/Publish/);
  });

  it('publishes with a customer-facing title and never leaks internal details', async () => {
    const { auth, slug, incident, user } = await setup();
    await request(app)
      .post(`/api/incidents/${incident.id}/publish`)
      .set(auth)
      .send({ publicTitle: 'Card payments failing for some customers' })
      .expect(200);
    await request(app)
      .post(`/api/incidents/${incident.id}/status-updates`)
      .set(auth)
      .send({ message: 'We are investigating failed card payments.' })
      .expect(201);
    const second = await request(app)
      .post(`/api/incidents/${incident.id}/status-updates`)
      .set(auth)
      .send({ message: 'Cause identified, a fix is rolling out.', status: 'identified' })
      .expect(201);
    expect(second.body.incident.status).toBe('identified');

    const res = await publicPage(slug).expect(200);
    expect(res.body.overall).toBe('major_outage');
    expect(res.body.active).toHaveLength(1);
    expect(res.body.active[0]).toMatchObject({
      ref: `INC-${incident.ref}`,
      title: 'Card payments failing for some customers',
      status: 'identified',
      impact: 'major_outage',
    });
    // Newest update first
    expect(res.body.active[0].updates.map((u: { message: string }) => u.message)).toEqual([
      'Cause identified, a fix is rolling out.',
      'We are investigating failed card payments.',
    ]);

    const raw = JSON.stringify(res.body);
    for (const secret of ['pg-primary-3', 'deploy bot', user.email, user.name, user.id, incident.id]) {
      expect(raw).not.toContain(secret);
    }

    // The internal timeline records all of it
    const detail = await request(app).get(`/api/incidents/${incident.id}`).set(auth);
    expect(detail.body.events.map((e: { kind: string }) => e.kind)).toEqual([
      'declared',
      'published',
      'public_update',
      'status_changed',
      'public_update',
    ]);
  });

  it('moves resolved incidents to recent history and drops them after 14 days', async () => {
    const { auth, slug, incident } = await setup();
    await request(app).post(`/api/incidents/${incident.id}/publish`).set(auth).send({});
    await request(app)
      .post(`/api/incidents/${incident.id}/status-updates`)
      .set(auth)
      .send({ message: 'This incident has been resolved.', status: 'resolved' })
      .expect(201);

    let res = await publicPage(slug);
    expect(res.body.overall).toBe('operational');
    expect(res.body.recent).toHaveLength(1);
    // No public title set, so the internal title is used
    expect(res.body.recent[0].title).toBe('pg-primary-3 connection pool exhausted');

    await db
      .update(incidents)
      .set({ resolvedAt: new Date(Date.now() - 15 * 24 * 60 * 60 * 1000) })
      .where(eq(incidents.id, incident.id));
    res = await publicPage(slug);
    expect(res.body.recent).toHaveLength(0);
  });

  it('hides unpublished incidents and logs reopening clearly', async () => {
    const { auth, slug, incident } = await setup();
    await request(app).post(`/api/incidents/${incident.id}/publish`).set(auth).send({});
    await request(app).post(`/api/incidents/${incident.id}/unpublish`).set(auth).expect(200);
    expect((await publicPage(slug)).body.active).toHaveLength(0);

    await request(app).patch(`/api/incidents/${incident.id}`).set(auth).send({ status: 'resolved' });
    await request(app).patch(`/api/incidents/${incident.id}`).set(auth).send({ status: 'investigating' });
    const detail = await request(app).get(`/api/incidents/${incident.id}`).set(auth);
    expect(detail.body.events.at(-1).body).toBe('Incident reopened (now investigating)');
    expect(detail.body.incident.resolvedAt).toBeNull();
  });

  it("404s for unknown pages and other teams' incidents", async () => {
    const { incident } = await setup();
    await publicPage('no-such-team').expect(404);
    const other = await request(app)
      .post('/api/auth/register')
      .send({ name: 'Eve', email: 'eve@example.com', password: 'password123' });
    await request(app)
      .post(`/api/incidents/${incident.id}/publish`)
      .set('Authorization', `Bearer ${other.body.token}`)
      .send({})
      .expect(404);
  });
});
