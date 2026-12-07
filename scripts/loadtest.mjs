// Realtime load test: many incident rooms, several responders each, everyone
// chatting and editing the shared checklist at once. Measures how long it takes
// for a message or CRDT edit to reach every other client in the room.
//
//   node scripts/loadtest.mjs --urls http://localhost:4001,http://localhost:4002 \
//        --rooms 50 --users-per-room 10 --duration 60
//
// Clients are spread round-robin across the given URLs (instances), so
// deliveries between them go through Redis.
import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import * as Y from 'yjs';
import { api, connectSocket, percentiles, pool, sleep } from './lib.mjs';

const { values: opt } = parseArgs({
  options: {
    urls: { type: 'string', default: 'http://localhost:4000' },
    rooms: { type: 'string', default: '20' },
    'users-per-room': { type: 'string', default: '10' },
    duration: { type: 'string', default: '30' },
    'chat-interval': { type: 'string', default: '2000' }, // ms between chat messages per user
    'edit-interval': { type: 'string', default: '3000' }, // ms between checklist edits per user
    json: { type: 'string' },
  },
});
const urls = opt.urls.split(',');
const ROOMS = Number(opt.rooms);
const PER_ROOM = Number(opt['users-per-room']);
const DURATION_MS = Number(opt.duration) * 1000;
const CHAT_MS = Number(opt['chat-interval']);
const EDIT_MS = Number(opt['edit-interval']);
const TOTAL = ROOMS * PER_ROOM;
const run = Date.now().toString(36);

console.log(`Setting up ${ROOMS} rooms x ${PER_ROOM} users = ${TOTAL} clients across ${urls.length} instance(s)…`);

// ---- Setup: one team, ROOMS incidents, TOTAL members ----
const owner = await api(urls[0], '/auth/register', {
  method: 'POST',
  body: { name: 'Load Owner', email: `owner-${run}@load.test`, password: 'password123', teamName: `Load ${run}` },
});
const team = (await api(urls[0], '/auth/me', { token: owner.token })).teams[0];
const incidents = await pool([...Array(ROOMS).keys()], 10, (i) =>
  api(urls[0], `/teams/${team.id}/incidents`, { method: 'POST', token: owner.token, body: { title: `Load room ${i}`, severity: 'sev3' } }).then((r) => r.incident.id),
);
const users = await pool([...Array(TOTAL).keys()], 16, async (i) => {
  const email = `u${i}-${run}@load.test`;
  const u = await api(urls[i % urls.length], '/auth/register', { method: 'POST', body: { name: `User ${i}`, email, password: 'password123' } });
  await api(urls[0], `/teams/${team.id}/members`, { method: 'POST', token: owner.token, body: { email } });
  return u;
});

// ---- Connect and join ----
const chatLatency = [];
const editLatency = [];
const joinTimes = [];
let connectErrors = 0;
let sentChat = 0;
let sentEdits = 0;
let rejected = 0;

const clients = (
  await pool(users, 50, async (u, i) => {
    const incidentId = incidents[Math.floor(i / PER_ROOM)];
    const base = urls[i % urls.length];
    const t0 = performance.now();
    try {
      const s = await connectSocket(base, u.token);
      const res = await s.emitWithAck('incident:join', incidentId);
      if (!res.ok) throw new Error(res.error);
      const doc = new Y.Doc();
      const sync = await s.emitWithAck('doc:sync', incidentId, Y.encodeStateVector(doc));
      Y.applyUpdate(doc, new Uint8Array(sync.data.update), 'remote');
      joinTimes.push(performance.now() - t0);

      // Every message carries its send time; all clients share this process's clock.
      s.on('chat:message', (m) => {
        const sent = Number(m.body.split('|')[1]);
        if (m.author?.id !== u.user.id && sent) chatLatency.push(Date.now() - sent);
      });
      const tasks = doc.getArray('tasks');
      tasks.observe((ev, tr) => {
        if (tr.origin !== 'remote') return;
        for (const d of ev.changes.added) for (const item of d.content.getContent()) {
          const sent = Number(String(item.get?.('title') ?? '').split('|')[1]);
          if (sent) editLatency.push(Date.now() - sent);
        }
      });
      s.on('doc:update', (id, update) => id === incidentId && Y.applyUpdate(doc, new Uint8Array(update), 'remote'));
      doc.on('update', (update, origin) => origin !== 'remote' && s.emit('doc:update', incidentId, update));
      return { s, doc, incidentId };
    } catch {
      connectErrors++;
      return null;
    }
  })
).filter(Boolean);

console.log(`Connected ${clients.length}/${TOTAL} clients. Running for ${DURATION_MS / 1000}s…`);

// ---- Load ----
const stopAt = Date.now() + DURATION_MS;
await Promise.all(
  clients.map(async (c, i) => {
    // Stagger start so clients don't fire in lockstep
    await sleep(Math.random() * Math.min(CHAT_MS, EDIT_MS));
    let nextChat = Date.now();
    let nextEdit = Date.now() + Math.random() * EDIT_MS;
    while (Date.now() < stopAt) {
      const now = Date.now();
      if (now >= nextChat) {
        nextChat += CHAT_MS;
        sentChat++;
        c.s.emitWithAck('chat:send', { incidentId: c.incidentId, body: `msg|${Date.now()}` }).then((r) => !r.ok && rejected++);
      }
      if (now >= nextEdit) {
        nextEdit += EDIT_MS;
        sentEdits++;
        const m = new Y.Map();
        c.doc.transact(() => {
          m.set('id', randomUUID());
          m.set('title', new Y.Text(`task|${Date.now()}|${i}`));
          m.set('done', false);
          m.set('assigneeId', null);
          c.doc.getArray('tasks').push([m]);
        });
      }
      await sleep(Math.max(5, Math.min(nextChat, nextEdit) - Date.now()));
    }
  }),
);
await sleep(3000); // let in-flight deliveries land
clients.forEach((c) => c.s.disconnect());

// ---- Report ----
const expectedChat = (sentChat - rejected) * (PER_ROOM - 1);
const expectedEdits = sentEdits * (PER_ROOM - 1);
const r = (x) => (x === undefined ? '-' : `${Math.round(x)} ms`);
const result = {
  instances: urls.length,
  clients: clients.length,
  connectErrors,
  rooms: ROOMS,
  usersPerRoom: PER_ROOM,
  durationS: DURATION_MS / 1000,
  join: percentiles(joinTimes),
  chat: { sent: sentChat, rejected, delivered: chatLatency.length, expected: expectedChat, ...percentiles(chatLatency) },
  edits: { sent: sentEdits, delivered: editLatency.length, expected: expectedEdits, ...percentiles(editLatency) },
  throughputPerSecond: Math.round((chatLatency.length + editLatency.length) / (DURATION_MS / 1000)),
};

console.log(`
| Metric | Value |
| --- | --- |
| Instances | ${result.instances} |
| Concurrent clients | ${result.clients} (${connectErrors} failed to connect) |
| Rooms x users per room | ${ROOMS} x ${PER_ROOM} |
| Join + initial doc sync (p50 / p95) | ${r(result.join.p50)} / ${r(result.join.p95)} |
| Chat messages sent | ${sentChat} (${rejected} rejected) |
| Chat deliveries | ${chatLatency.length} of ${expectedChat} expected (${((chatLatency.length / Math.max(1, expectedChat)) * 100).toFixed(1)}%) |
| Chat latency p50 / p95 / p99 / max | ${r(result.chat.p50)} / ${r(result.chat.p95)} / ${r(result.chat.p99)} / ${r(result.chat.max)} |
| Checklist edits sent | ${sentEdits} |
| Edit deliveries | ${editLatency.length} of ${expectedEdits} expected (${((editLatency.length / Math.max(1, expectedEdits)) * 100).toFixed(1)}%) |
| Edit latency p50 / p95 / p99 / max | ${r(result.edits.p50)} / ${r(result.edits.p95)} / ${r(result.edits.p99)} / ${r(result.edits.max)} |
| Deliveries per second | ${result.throughputPerSecond} |
`);
if (opt.json) (await import('node:fs')).writeFileSync(opt.json, JSON.stringify(result, null, 2));
process.exit(0);
