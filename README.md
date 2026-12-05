# Incident War Room

A real-time collaborative workspace for handling production incidents. When something breaks, responders open a shared room with a live timeline, a task checklist, chat and presence. When it's resolved, an LLM drafts the postmortem from what happened in the room.

![CI](../../actions/workflows/ci.yml/badge.svg)

> Status: in active development. See the roadmap below.

![Incident room](docs/incident-room.png)

## Features

- [x] Monorepo scaffold (React + Node + Postgres + Redis)
- [x] Auth, teams and incidents (declare, severity, status workflow)
- [x] Append-only incident timeline, enforced by a Postgres trigger
- [x] Integration tests against a real database, CI on every push
- [ ] Live timeline, chat and presence over WebSockets
- [ ] Conflict-free collaborative checklist and notes (Yjs CRDTs)
- [ ] Public status page
- [ ] AI-drafted postmortems grounded in the timeline
- [ ] Horizontal scaling of WebSocket servers via Redis pub/sub
- [ ] Docker deployment, load testing

## Tech stack

| Layer | Choice |
| --- | --- |
| Frontend | React, TypeScript, Vite, React Router |
| API | Node.js, Express, Zod |
| Database | PostgreSQL with Drizzle ORM |
| Realtime | Socket.io / Yjs (planned) |
| Messaging | Redis pub/sub (planned) |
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

## Testing

```bash
npm test      # runs API integration tests against TEST_DATABASE_URL
```
