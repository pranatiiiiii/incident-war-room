# Incident War Room

A real-time collaborative workspace for handling production incidents. When something breaks, responders open a shared room with a live timeline, a task checklist, chat and presence. When it's resolved, an LLM drafts the postmortem from what happened in the room.

![CI](../../actions/workflows/ci.yml/badge.svg)

> Status: in active development. See the roadmap below.

![Incident room](docs/incident-room.png)

| Public status page | Team and audit log |
| --- | --- |
| ![Status page](docs/status-page.png) | ![Team page](docs/team-audit.png) |

| Postmortem draft with sources | A statement with no real source is flagged |
| --- | --- |
| ![Postmortem](docs/postmortem.png) | ![Flagged statement](docs/postmortem-flagged.png) |

## Features

- [x] Monorepo scaffold (React + Node + Postgres + Redis)
- [x] Auth, teams and incidents (declare, severity, status workflow)
- [x] Append-only incident timeline, enforced by a Postgres trigger
- [x] Integration tests against a real database, CI on every push
- [x] Live timeline, chat and presence over WebSockets, with pin-to-timeline
- [x] Conflict-free collaborative checklist and notes (Yjs CRDTs), editable offline
- [x] Public status page with customer-facing updates
- [x] Team roles and a team-wide audit log with CSV export
- [x] AI-drafted postmortems where every statement cites its evidence
- [ ] Horizontal scaling of WebSocket servers via Redis pub/sub
- [ ] Docker deployment, load testing

## Tech stack

| Layer | Choice |
| --- | --- |
| Frontend | React, TypeScript, Vite, React Router |
| API | Node.js, Express, Zod |
| Database | PostgreSQL with Drizzle ORM |
| Realtime | Socket.io, Yjs (CRDTs) |
| Messaging | Redis pub/sub (planned) |
| AI | Claude (Messages API, forced tool use), optional |
| Testing | Vitest, Supertest |

## Getting started

Requirements: Node 20+, Docker.

```bash
cp .env.example .env
docker compose up -d        # Postgres + Redis
npm install
npm run db:migrate
npm run dev                 # API on :4000, web on :5173
```

AI postmortem drafts are optional: set `ANTHROPIC_API_KEY` (and optionally `AI_MODEL`) in `.env`. Without a key, drafts are assembled from the incident record, so the feature still works for demos.

## Project structure

```
apps/
  server/   Express API, database schema, migrations
  web/      React frontend
```

## Design notes

- **Audit trail you can trust.** Every change to an incident (declared, status, severity, commander, notes) is written to `timeline_events` in the same transaction as the change. A Postgres trigger rejects `UPDATE` and `DELETE` on that table, so history can't be rewritten from the app or by mistake.
- **Deterministic ordering.** Events written in one transaction share a timestamp, so the timeline is ordered by a `bigserial` sequence rather than `occurred_at`. An integration test caught this.
- **No id probing.** Requests for another team's incidents return `404`, not `403`, so ids from other teams reveal nothing.

- **Realtime without trusting the client.** Sockets authenticate with the same JWT as the REST API, and joining a room runs the same membership check. Chat is only accepted from sockets that joined that room, and is rate limited per socket.
- **Broadcast after commit.** REST handlers publish to the room only after the database transaction commits, so clients never see a change that rolled back. Handlers publish through a small `Broadcaster` interface, so the transport can be swapped for Redis pub/sub when scaling out.
- **Reconnects catch up.** When a client reconnects it re-joins its room and refetches the incident, so updates made while it was offline aren't lost. Presence counts sockets per user, so closing one of two tabs doesn't mark you as gone.

- **Conflict-free editing.** The checklist and notes live in a Yjs document per incident. If two people type into the same task title at the same moment, both edits are kept; nobody's change is overwritten. Sync runs over the same authenticated socket as everything else rather than a separate y-websocket server, so there's one auth and membership path.
- **Offline edits merge back in.** The client keeps its own copy of the document. On every (re)connect it runs a state-vector handshake: the server sends what the client is missing and the client sends back what the server is missing, so edits made offline merge automatically.
- **CRDT with an audit trail.** The document is saved to Postgres after a short debounce, with a maximum wait so continuous typing can't defer it forever, and it's flushed on shutdown. Each save projects the checklist into a normal `tasks` table and writes "task added" and "task completed" events to the timeline, credited to whoever made the change.

- **Public status page that can't leak.** Customers only see incidents someone explicitly published, under an optional customer-facing title, with updates written for them. These are stored separately from the internal timeline. A test checks that internal titles, summaries, names, emails and ids never appear in the public response. The response is cacheable by a CDN (`s-maxage=15`) but browsers always revalidate, so a customer who reloads during an outage never sees an old "all clear".
- **Roles with guard rails.** Admins manage members, only owners change owner roles, and a team always keeps at least one owner. The audit log is admin-only, cursor-paginated and exports CSV with protection against spreadsheet formula injection.

- **Postmortems that can't make things up quietly.** Every timeline event, chat message, task, note line and incident fact gets a short id (`E3`, `C2`, `T1`, `N4`, `I1`). The model (Claude, via a forced tool call that returns structured JSON) must cite ids for every statement, and the server checks each citation. Invented ids are caught and the statement is marked *needs source* instead of being trusted or silently dropped. Timeline times are taken from the cited events, never from the model, and owners must be real teammates. The draft shows how many statements are backed by evidence, and hovering a citation shows what it says.
- **Prompt injection is treated as data.** Responders type freely during incidents, so the evidence goes in a delimited data block and the prompt says never to follow instructions inside it. A test plants an injection in the notes and checks it only reaches the model as data. Citation checking limits the damage if a model is fooled anyway.
- **Draft, then edit together.** The draft is written into the incident's shared Yjs document, so it appears live in everyone's editor and the team refines it collaboratively. Regenerating never overwrites the team's edits without confirmation, only one generation runs per incident at a time, and malformed model output is retried once.

## API

| Method | Path | Description |
| --- | --- | --- |
| POST | `/api/auth/register` | Create account (and a starter team) |
| POST | `/api/auth/login` | Get a JWT |
| GET | `/api/auth/me` | Current user and teams |
| GET/POST | `/api/teams/:teamId/members` | List or add teammates (admin) |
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
| PATCH/DELETE | `/api/teams/:teamId/members/:userId` | Change role, remove member or leave |
| GET | `/api/teams/:teamId/audit?kind=&incident=&before=&format=csv` | Audit log (admin) |

### Realtime events (Socket.io at `/api/socket.io`)

| Direction | Event | Payload |
| --- | --- | --- |
| client → server | `incident:join` | incident id, acks with current presence |
| client → server | `chat:send` | `{ incidentId, body }`, acks with the saved message |
| server → client | `timeline:event` | new timeline event |
| server → client | `incident:updated` | incident after a change |
| server → client | `chat:message` | new or updated chat message |
| server → client | `presence:update` | `{ incidentId, users }` |
| client → server | `doc:sync` | incident id and Yjs state vector, acks with the missing update and the server's state vector |
| both ways | `doc:update` | binary Yjs update, relayed to the rest of the room |

## Testing

```bash
npm test      # API, realtime and CRDT integration tests + frontend unit tests
```
