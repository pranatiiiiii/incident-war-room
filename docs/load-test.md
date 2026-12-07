# Load test

`scripts/loadtest.mjs` simulates many incident rooms at once. Every simulated responder:

- opens a WebSocket, joins their incident room and does the initial CRDT sync
- sends a chat message every 2 seconds
- adds a checklist item (a Yjs edit) every 3 seconds

Each message carries its send time, and every other client in the room records how long it took to arrive. Clients are spread round-robin across both API instances, so most deliveries cross instances through Redis.

```bash
node scripts/loadtest.mjs --urls http://localhost:4001,http://localhost:4002 \
  --rooms 50 --users-per-room 10 --duration 60
```

## Setup

Two production builds of the API (`node apps/server/dist/index.js` with `REDIS_URL` set), one Postgres 16 and one Redis 7. **Everything, including the load generator, ran on one 2 vCPU / 7 GB machine**, so these numbers are a conservative floor, not a ceiling.

## Results

### 500 concurrent clients (50 rooms × 10 responders, 60 s)

| Metric | Result |
| --- | --- |
| Clients connected | 500 / 500 |
| Join + initial doc sync | p50 134 ms · p95 206 ms |
| Chat messages | 14,999 sent → **134,991 of 134,991 deliveries (100%)** |
| Chat latency | **p50 3 ms · p95 27 ms · p99 55 ms** · max 139 ms |
| Checklist edits (CRDT) | 9,839 sent → **88,551 of 88,551 deliveries (100%)** |
| Edit latency | **p50 3 ms · p95 23 ms · p99 52 ms** · max 120 ms |
| Throughput | ~3,700 deliveries per second |
| Server errors | 0 |

**Data integrity after the run:** 9,839 checklist edits produced exactly 9,839 saved tasks and 9,839 "task added" timeline events (one per task, no duplicates from the two instances), and all 14,999 chat messages were stored.

### 1,000 concurrent clients (100 rooms × 10 responders, 60 s)

| Metric | Result |
| --- | --- |
| Clients connected | 1,000 / 1,000 |
| Join + initial doc sync | p50 93 ms · p95 149 ms |
| Chat deliveries | 269,901 of 269,901 (100%) |
| Chat latency | p50 101 ms · p95 1,551 ms · p99 2,065 ms |
| Edit deliveries | 176,895 of 176,895 (100%) |
| Edit latency | p50 53 ms · p95 295 ms · p99 566 ms |
| Throughput | ~7,400 deliveries per second |

Nothing was lost, but latency grows. CPU sampling during the run showed the three Node processes (two API instances and the load generator) saturating both cores while Postgres stayed around 8%. Raising the database pool from 10 to 20 connections made no difference, which confirms the limit was CPU on this shared machine rather than the database. Chat is slower than edits at this load because each message is written to Postgres before it is broadcast, so it waits behind a busy event loop twice.

## Takeaways

- 500 concurrent responders on 2 vCPUs with p95 under 30 ms and zero loss.
- Throughput roughly doubled from 500 to 1,000 clients with no dropped messages; latency degrades gracefully once CPU is saturated.
- Next step for higher numbers: run the load generator on a separate machine and give each API instance its own cores. Instances are stateless apart from Redis and Postgres, so they can be added behind the load balancer.
