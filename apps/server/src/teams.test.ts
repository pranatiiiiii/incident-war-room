import { sql } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from './app.js';
import { createDb } from './db/index.js';
import { runMigrations } from './db/migrate.js';
import { csvCell } from './routes/teams.js';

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

async function signup(name: string, email: string) {
  const res = await request(app).post('/api/auth/register').send({ name, email, password: 'password123' });
  const auth = { Authorization: `Bearer ${res.body.token}` };
  const me = await request(app).get('/api/auth/me').set(auth);
  return { auth, user: res.body.user, teamId: me.body.teams[0].id as string };
}

/** Owner A with member B on A's team. */
async function team() {
  const a = await signup('Asha', 'a@example.com');
  const b = await signup('Bilal', 'b@example.com');
  await request(app).post(`/api/teams/${a.teamId}/members`).set(a.auth).send({ email: 'b@example.com' }).expect(201);
  return { a, b, teamId: a.teamId };
}

describe('team roles', () => {
  it('enforces owner and admin rules', async () => {
    const { a, b, teamId } = await team();
    const members = `/api/teams/${teamId}/members`;

    // Members can't manage roles; owners can promote to admin
    await request(app).patch(`${members}/${a.user.id}`).set(b.auth).send({ role: 'member' }).expect(403);
    await request(app).patch(`${members}/${b.user.id}`).set(a.auth).send({ role: 'admin' }).expect(200);

    // Admins can't create owners or touch existing owners
    await request(app).patch(`${members}/${b.user.id}`).set(b.auth).send({ role: 'owner' }).expect(403);
    await request(app).patch(`${members}/${a.user.id}`).set(b.auth).send({ role: 'member' }).expect(403);
    await request(app).delete(`${members}/${a.user.id}`).set(b.auth).expect(403);

    // The last owner can't step down or leave
    expect((await request(app).patch(`${members}/${a.user.id}`).set(a.auth).send({ role: 'admin' }).expect(400)).body.error).toMatch(/at least one owner/);
    await request(app).delete(`${members}/${a.user.id}`).set(a.auth).expect(400);

    // With a second owner, the first can step down
    await request(app).patch(`${members}/${b.user.id}`).set(a.auth).send({ role: 'owner' }).expect(200);
    await request(app).patch(`${members}/${a.user.id}`).set(a.auth).send({ role: 'member' }).expect(200);
  });

  it('lets members leave and removes their access', async () => {
    const { a, b, teamId } = await team();
    await request(app).delete(`/api/teams/${teamId}/members/${b.user.id}`).set(b.auth).expect(204);
    await request(app).get(`/api/teams/${teamId}/incidents`).set(b.auth).expect(404);
    await request(app).delete(`/api/teams/${teamId}/members/${b.user.id}`).set(a.auth).expect(404);
  });
});

describe('audit log', () => {
  async function withHistory() {
    const t = await team();
    const declare = (title: string) =>
      request(app).post(`/api/teams/${t.teamId}/incidents`).set(t.a.auth).send({ title, severity: 'sev2' });
    const one = (await declare('Checkout errors')).body.incident;
    const two = (await declare('Search latency')).body.incident;
    await request(app).patch(`/api/incidents/${one.id}`).set(t.b.auth).send({ status: 'identified' });
    await request(app).post(`/api/incidents/${two.id}/events`).set(t.b.auth).send({ body: '=HYPERLINK("http://evil.example","click")' });
    return { ...t, one, two };
  }

  it('is limited to admins and owners', async () => {
    const { b, teamId } = await withHistory();
    await request(app).get(`/api/teams/${teamId}/audit`).set(b.auth).expect(403);
  });

  it('lists events across incidents, newest first, with filters', async () => {
    const { a, teamId, one } = await withHistory();
    const all = await request(app).get(`/api/teams/${teamId}/audit`).set(a.auth).expect(200);
    expect(all.body.events.map((e: { kind: string }) => e.kind)).toEqual(['note', 'status_changed', 'declared', 'declared']);
    expect(all.body.events[0]).toMatchObject({ author: { name: 'Bilal' }, incident: { title: 'Search latency' } });
    expect(all.body.nextCursor).toBeNull();

    const notes = await request(app).get(`/api/teams/${teamId}/audit?kind=note`).set(a.auth);
    expect(notes.body.events).toHaveLength(1);

    const forOne = await request(app).get(`/api/teams/${teamId}/audit?incident=${one.ref}`).set(a.auth);
    expect(forOne.body.events.map((e: { kind: string }) => e.kind)).toEqual(['status_changed', 'declared']);

    await request(app).get(`/api/teams/${teamId}/audit?kind=bogus`).set(a.auth).expect(400);
  });

  it('paginates with a cursor without gaps or overlap', async () => {
    const { a, teamId } = await withHistory();
    const first = await request(app).get(`/api/teams/${teamId}/audit?limit=3`).set(a.auth);
    expect(first.body.events).toHaveLength(3);
    expect(first.body.nextCursor).toBeTruthy();
    const second = await request(app).get(`/api/teams/${teamId}/audit?limit=3&before=${first.body.nextCursor}`).set(a.auth);
    expect(second.body.events).toHaveLength(1);
    expect(second.body.nextCursor).toBeNull();
    const ids = [...first.body.events, ...second.body.events].map((e: { id: string }) => e.id);
    expect(new Set(ids).size).toBe(4);
  });

  it('exports CSV safe to open in a spreadsheet', async () => {
    const { a, teamId } = await withHistory();
    const res = await request(app).get(`/api/teams/${teamId}/audit?format=csv`).set(a.auth).expect(200);
    expect(res.headers['content-type']).toMatch(/text\/csv/);
    expect(res.headers['content-disposition']).toMatch(/attachment; filename="audit-log-/);
    const lines = res.text.split('\r\n');
    expect(lines[0]).toBe('time,incident,incident_title,event,actor,actor_email,details');
    expect(lines).toHaveLength(5);
    expect(lines[1]).toContain(`"'=HYPERLINK(""http://evil.example"",""click"")"`);
  });

  it('csvCell quotes and neutralises formulas', () => {
    expect(csvCell('plain')).toBe('"plain"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell('+1-555')).toBe(`"'+1-555"`);
    expect(csvCell(null)).toBe('""');
  });
});
