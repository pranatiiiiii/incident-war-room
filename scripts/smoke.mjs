// End-to-end smoke test against a running deployment (used in CI against the
// Docker stack behind nginx). Usage: node scripts/smoke.mjs http://localhost:8080
import { api, connectSocket, sleep } from './lib.mjs';

const base = process.argv[2] ?? 'http://localhost:8080';
const id = Date.now();
const check = (cond, msg) => {
  if (!cond) throw new Error(`FAILED: ${msg}`);
  console.log(`ok - ${msg}`);
};

const page = await fetch(base);
check(page.ok && (await page.text()).includes('<div id="root">'), 'web app is served');

// Several health checks should be answered by both instances behind nginx
const instances = new Set();
for (let i = 0; i < 10; i++) {
  const h = await api(base, '/health');
  check(h.ok && h.database && h.redis, `health check ${i + 1} (instance ${h.instance})`);
  instances.add(h.instance);
}
console.log(`instances seen behind the load balancer: ${[...instances].join(', ')}`);

const a = await api(base, '/auth/register', { method: 'POST', body: { name: 'Smoke A', email: `a${id}@smoke.test`, password: 'password123' } });
const b = await api(base, '/auth/register', { method: 'POST', body: { name: 'Smoke B', email: `b${id}@smoke.test`, password: 'password123' } });
const me = await api(base, '/auth/me', { token: a.token });
const team = me.teams[0];
await api(base, `/teams/${team.id}/members`, { method: 'POST', token: a.token, body: { email: `b${id}@smoke.test` } });
const { incident } = await api(base, `/teams/${team.id}/incidents`, { method: 'POST', token: a.token, body: { title: 'Smoke test incident', severity: 'sev3' } });

// Open several sockets so they land on different instances, then check fan-out
const sockets = await Promise.all([a, b, a, b].map((u) => connectSocket(base, u.token)));
for (const s of sockets) check((await s.emitWithAck('incident:join', incident.id)).ok, 'socket joined the incident room');
const received = sockets.map((s) => new Promise((r) => s.once('chat:message', r)));
await sockets[0].emitWithAck('chat:send', { incidentId: incident.id, body: 'smoke chat' });
const got = await Promise.race([Promise.all(received), sleep(5000).then(() => null)]);
check(got && got.every((m) => m.body === 'smoke chat'), 'chat reached every socket');

await api(base, `/incidents/${incident.id}/publish`, { method: 'POST', token: a.token, body: {} });
await api(base, `/incidents/${incident.id}/status-updates`, { method: 'POST', token: a.token, body: { message: 'Investigating the smoke.' } });
const status = await api(base, `/public/status/${team.slug}`);
check(status.overall === 'degraded' && status.active.length === 1, 'public status page shows the incident');

sockets.forEach((s) => s.disconnect());
console.log('smoke test passed');
process.exit(0);
