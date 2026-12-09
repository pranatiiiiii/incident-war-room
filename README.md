# Incident War Room

A real-time collaborative workspace for handling production incidents. When something breaks, responders open a shared room with a live timeline, chat, presence, and a checklist and notes that several people can edit at once, even offline. Customers follow along on a public status page. Afterwards, a postmortem is drafted from everything recorded in the room, and every statement cites the evidence it came from.

![CI](../../actions/workflows/ci.yml/badge.svg)

**Highlights**

- Conflict-free collaborative editing with Yjs CRDTs, including offline edits that merge on reconnect
- Runs as several stateless instances behind a load balancer, kept in sync through Redis
- Load tested at **500 concurrent clients on 2 vCPUs: 100% delivery, p95 latency 27 ms**, with every edit saved exactly once
- AI postmortems grounded in evidence: invented citations are detected and flagged, not trusted
- 55 automated tests, including multi-instance tests with two real servers; CI boots the full Docker stack and tests failover

![Incident room](docs/incident-room.png)

| Public status page | Team and audit log |
| --- | --- |
| ![Status page](docs/status-page.png) | ![Team page](docs/team-audit.png) |

| Postmortem draft with sources | A statement with no real source is flagged |
| --- | --- |
| ![Postmortem](docs/postmortem.png) | ![Flagged statement](docs/postmortem-flagged.png) |

## Architecture

```mermaid
flowchart LR
  B1[Browser] & B2[Browser] & B3[Browser] -->|HTTPS + WebSocket| LB[nginx]
  LB --> A1[API instance 1]
  LB --> A2[API instance 2]
  A1 <-->|Socket.io adapter,<br/>Yjs relay, locks| R[(Redis)]
  A2 <--> R
  A1 --> P[(PostgreSQL)]
  A2 --> P
  A1 -.->|optional| C[Claude API]
```

Each API instance serves the REST API, the WebSocket layer and the built React app. Instances hold no state that others depend on: Redis carries broadcasts, CRDT edits and locks between them, and Postgres is the source of truth.

## Features

- **Incidents:** declare, set severity and commander, move through investigating → identified → monitoring → resolved, reopen
- **Append-only timeline:** every change is logged; a Postgres trigger makes it impossible to edit history
- **Live room:** timeline, status, chat and presence update instantly for everyone; pin important chat messages to the timeline
- **Collaborative checklist and notes:** simultaneous edits never overwrite each other; edit offline and merge on reconnect
- **Public status page:** publish incidents under customer-friendly titles, post updates from templates, no internal details exposed
- **Teams and roles:** owners, admins and members with guard rails; team-wide audit log with filters and CSV export
- **AI postmortems:** drafted from the timeline, chat, checklist and notes; every statement cites evidence; edited together live

## Tech stack

| Layer | Choice |
| --- | --- |
| Frontend | React, TypeScript, Vite, React Router |
| API | Node.js, Express, Zod |
| Database | PostgreSQL, Drizzle ORM |
| Realtime | Socket.io, Yjs (CRDTs) |
| Scaling | Redis (Socket.io adapter, pub/sub, locks), nginx |
| AI | Claude via the Messages API with forced tool use (optional) |
| Testing | Vitest, Supertest, Playwright for browser checks |
| Delivery | Docker, Docker Compose, GitHub Actions, Render blueprint |

## Running it

### Development

Requirements: Node 20+, Docker.

```bash
cp .env.example .env
docker compose up -d        # Postgres + Redis
npm install
npm run db:migrate
npm run dev                 # API on :4000, web on :5173
```

If PostgreSQL or Redis is already installed on your machine, port 5432 or 6379 will be taken. Set `POSTGRES_PORT=5433` (or `REDIS_PORT`) in `.env` and use the same port in `DATABASE_URL` / `TEST_DATABASE_URL` / `REDIS_URL`.

AI postmortem drafts are optional: set `ANTHROPIC_API_KEY` (and optionally `AI_MODEL`) in `.env`. Without a key, drafts are assembled from the incident record, so the feature still works for demos.

### Production-like stack (two instances behind nginx)

```bash
JWT_SECRET=$(openssl rand -hex 32) docker compose -f docker-compose.prod.yml up --build
# open http://localhost:8080
```

This starts Postgres, Redis, a one-shot migration job, two API instances and nginx. CI runs exactly this on every push, then stops one instance to check failover.

### Deploy to Render

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/pranatiiiiii/incident-war-room)

`render.yaml` creates the web service from the Dockerfile, a Postgres database and a Key Value (Redis) instance, generates `JWT_SECRET`, and runs migrations on boot. Free plans are enough for a demo; free web services sleep when idle, so the first request afterwards is slow.

## Design notes

### Data integrity

- **Audit trail you can trust.** Every change to an incident is written to `timeline_events` in the same transaction as the change. A Postgres trigger rejects `UPDATE` and `DELETE` on that table, so history can't be rewritten from the app or by mistake.
- **Deterministic ordering.** Events written in one transaction share a timestamp, so the timeline is ordered by a `bigserial` sequence rather than `occurred_at`. An integration test caught this.
- **No id probing.** Requests for another team's incidents return `404`, not `403`, so ids from other teams reveal nothing.

### Realtime

- **Realtime without trusting the client.** Sockets authenticate with the same JWT as the REST API, and joining a room runs the same membership check. Chat is only accepted from sockets that joined that room, and is rate limited per socket.
- **Broadcast after commit.** REST handlers publish to the room only after the database transaction commits, so clients never see a change that rolled back.
- **Reconnects catch up.** A reconnecting client re-joins its room and refetches the incident, so updates made while it was offline aren't lost.

### Collaborative editing

- **Conflict-free editing.** The checklist and notes live in a Yjs document per incident. If two people type into the same task title at the same moment, both edits are kept. Sync runs over the same authenticated socket as everything else, so there's one auth and membership path.
- **Offline edits merge back in.** The client keeps its own copy of the document. On every (re)connect it runs a state-vector handshake: the server sends what the client is missing and the client sends back what the server is missing.
- **CRDT with an audit trail.** The document is saved after a short debounce, with a maximum wait so continuous typing can't defer it forever. Each save projects the checklist into a normal `tasks` table and writes "task added" and "task completed" events to the timeline, credited to whoever made the change.

### Scaling out

- **Shared rooms.** The Socket.io Redis adapter makes rooms and broadcasts span every instance. Clients use WebSocket-only transport, so the load balancer needs no sticky sessions.
- **Presence that can't drift.** Presence is computed from who is actually connected to the room on every instance (`fetchSockets` through the adapter), so there is no counter to get out of sync and a crashed instance can't leave ghosts.
- **One document, many copies.** Each instance holds an in-memory copy of an incident's Yjs document. Edits are relayed between instances over Redis pub/sub, and an instance that loads a document asks its peers for edits they haven't saved yet.
- **Saves that can't clobber each other.** Saving takes a Postgres advisory lock for that incident and merges with what's stored before writing. Two instances can't overwrite each other's edits or log the same checklist change twice. The load test confirms this: 9,839 edits produced exactly 9,839 tasks and 9,839 events.
- **Operational basics.** `/api/health` checks Postgres and Redis and returns 503 if either is down. Shutdown disconnects clients (they reconnect elsewhere and resync), saves open documents, then closes connections. Migrations take an advisory lock so instances can boot together, and the postmortem generation lock is cluster-wide.

### Status page and roles

- **Public status page that can't leak.** Customers only see incidents someone explicitly published, under an optional customer-facing title, with updates written for them and stored separately from the internal timeline. A test checks that internal titles, summaries, names, emails and ids never appear in the public response. A CDN can cache it (`s-maxage=15`) but browsers always revalidate, so a customer who reloads during an outage never sees an old "all clear".
- **Roles with guard rails.** Admins manage members, only owners change owner roles, and a team always keeps at least one owner. The audit log is admin-only, cursor-paginated and exports CSV with protection against spreadsheet formula injection.

### AI postmortems

- **Postmortems that can't make things up quietly.** Every timeline event, chat message, task, note line and incident fact gets a short id (`E3`, `C2`, `T1`, `N4`, `I1`). The model must cite ids for every statement, and the server checks each citation. Invented ids are caught and the statement is marked *needs source* instead of being trusted or silently dropped. Timeline times come from the cited events, never from the model, and owners must be real teammates.
- **Prompt injection is treated as data.** Responders type freely during incidents, so the evidence goes in a delimited data block and the prompt says never to follow instructions inside it. A test plants an injection in the notes and checks it only reaches the model as data.
- **Draft, then edit together.** The draft is written into the incident's shared Yjs document, so it appears live in everyone's editor. Regenerating never overwrites the team's edits without confirmation.

## Load test

`scripts/loadtest.mjs` simulates many incident rooms of responders chatting and editing the checklist at once, spread across instances, and measures how long each message takes to reach everyone else. Full method and results are in [docs/load-test.md](docs/load-test.md).

| | 500 clients (50 rooms × 10) | 1,000 clients (100 rooms × 10) |
| --- | --- | --- |
| Delivered | 100% of 223,542 | 100% of 446,796 |
| Chat latency p50 / p95 | 3 ms / 27 ms | 101 ms / 1,551 ms |
| CRDT edit latency p50 / p95 | 3 ms / 23 ms | 53 ms / 295 ms |
| Throughput | ~3,700 deliveries/s | ~7,400 deliveries/s |

Both instances, Postgres, Redis and the load generator shared one 2 vCPU machine. At 1,000 clients CPU was saturated (the load generator alone used a full core), so latency rose but no message was lost.

## API

| Method | Path | Description |
| --- | --- | --- |
| POST | `/api/auth/register` | Create account (and a starter team) |
| POST | `/api/auth/login` | Get a JWT |
| GET | `/api/auth/me` | Current user and teams |
| GET | `/api/health` | Postgres and Redis health, 503 if either is down |
| GET/POST | `/api/teams/:teamId/members` | List or add teammates (admin) |
| PATCH/DELETE | `/api/teams/:teamId/members/:userId` | Change role, remove member or leave |
| GET | `/api/teams/:teamId/audit?kind=&incident=&before=&format=csv` | Audit log (admin) |
| GET | `/api/teams/:teamId/incidents?status=open\|resolved\|all` | List incidents |
| POST | `/api/teams/:teamId/incidents` | Declare an incident |
| GET | `/api/incidents/:id` | Incident with timeline and tasks |
| PATCH | `/api/incidents/:id` | Change status, severity, commander, title |
| POST | `/api/incidents/:id/events` | Post a timeline update |
| GET | `/api/incidents/:id/messages` | Chat history (latest 200) |
| POST | `/api/incidents/:id/messages/:messageId/pin` | Pin a chat message to the timeline |
| POST | `/api/incidents/:id/publish` · `/unpublish` | Show or hide on the status page |
| GET/POST | `/api/incidents/:id/status-updates` | Customer updates (posting can change status) |
| GET | `/api/public/status/:slug` | Public status page data, no auth |
| GET | `/api/incidents/:id/postmortem` | Latest draft with citations and stats |
| POST | `/api/incidents/:id/postmortem/generate` | Draft a postmortem (`{ replace: true }` to overwrite) |

### Realtime events (Socket.io at `/api/socket.io`)

| Direction | Event | Payload |
| --- | --- | --- |
| client → server | `incident:join` | incident id, acks with current presence |
| client → server | `chat:send` | `{ incidentId, body }`, acks with the saved message |
| client → server | `doc:sync` | Yjs state vector, acks with the missing update and the server's state vector |
| both ways | `doc:update` | binary Yjs update, relayed to the rest of the room |
| server → client | `timeline:event` | new timeline event |
| server → client | `incident:updated` | incident after a change |
| server → client | `chat:message` | new or updated chat message |
| server → client | `presence:update` | `{ incidentId, users }` |
| server → client | `status:update` · `postmortem:updated` | customer update posted · postmortem regenerated |

## Testing

```bash
npm test      # 47 API, realtime, CRDT and multi-instance tests + 8 frontend unit tests
node scripts/smoke.mjs http://localhost:8080            # end-to-end check of a running deployment
node scripts/loadtest.mjs --urls http://localhost:4001,http://localhost:4002 --rooms 50 --users-per-room 10
```

The multi-instance tests start two real servers sharing Redis and Postgres and check presence, broadcasts, chat, CRDT sync, handing over unsaved edits, duplicate-free saving and the cluster-wide lock.

## Project structure

```
apps/
  server/        Express API, Socket.io, Yjs document store, AI postmortems, migrations
  web/           React frontend
scripts/         smoke test and load test
deploy/          nginx config
docs/            screenshots and load test report
Dockerfile, docker-compose.prod.yml, render.yaml
```
