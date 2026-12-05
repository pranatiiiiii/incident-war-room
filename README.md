# Incident War Room

A real-time collaborative workspace for handling production incidents. When something breaks, responders open a shared room with a live timeline, a task checklist, chat and presence. When it's resolved, an LLM drafts the postmortem from what happened in the room.

> Status: in active development. See the roadmap below.

## Features

- [x] Monorepo scaffold (React + Node + Postgres + Redis)
- [ ] Auth, teams and incidents (declare, severity, status workflow)
- [ ] Append-only incident timeline (audit trail)
- [ ] Live timeline, chat and presence over WebSockets
- [ ] Conflict-free collaborative checklist and notes (Yjs CRDTs)
- [ ] Public status page
- [ ] AI-drafted postmortems grounded in the timeline
- [ ] Horizontal scaling of WebSocket servers via Redis pub/sub
- [ ] Docker, CI, load testing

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
