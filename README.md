# RushLock

[![CI](https://github.com/georgejosephcodes/RushLock/actions/workflows/ci.yml/badge.svg)](https://github.com/georgejosephcodes/RushLock/actions/workflows/ci.yml)

**Live API:** [flashdrop-fogw.onrender.com](https://flashdrop-fogw.onrender.com) *(Render free tier — allow ~15s cold wake on first load)*

> High-concurrency flash sale & ticket booking engine — built to handle the exact problem Ticketmaster, BookMyShow, and Nike SNKRS face: **10,000+ requests competing for 100 items at the exact same second without overselling or crashing the database.**

RushLock eliminates PostgreSQL row-locking bottlenecks by moving the hot reservation path into **Redis atomic Lua scripts** (sub-millisecond stock decrement, per-user cap, synchronous hold creation, and Redis `TIME` clock), sequencing state transitions through **Redis Streams**, persisting asynchronously via a **Write-Behind batching worker**, and pushing live status updates over **Socket.IO + Redis Pub/Sub**.

---

## Architecture

```mermaid
flowchart TD
    C["Client Burst (10,000 req / 200 conns)"] -->|"POST /api/orders/checkout"| A1["Express API (app)"]
    C -->|"POST /api/orders/:id/pay"| A1

    subgraph Ingest["Synchronous Ingest Path (Redis In-Memory)"]
        direction TB
        MW["JWT Auth → Token-Bucket Rate Limit (IP + User) → Idempotency Lease (SET NX)"]
        LUA["reserve_stock.lua (Idempotency Check · 1/User Cap · GET/DECR · SADD buyer · Redis TIME · SET hold · ZADD holds:expiry · XADD OrderReserved · SET reservation)"]
        CLAIM["claim_hold.lua (verify owner + deadline · DEL hold · ZREM · XADD OrderConfirmed)"]
        MW --> LUA
    end

    A1 --> MW
    A1 -->|"pay (auth + rate limit)"| CLAIM

    MW -->|"rate limited / duplicate in-flight"| S429["429 / 409"]
    A1 -->|"sale not started / unknown item"| S403["403 NOT_STARTED / 404"]
    LUA -->|"stock <= 0 / already reserved"| S409["409 SOLD_OUT / ALREADY_RESERVED"]
    LUA -->|"stock > 0 (or idempotent replay → same orderId)"| R202["202 RESERVED"]
    CLAIM -->|"owner + in time"| R200["200 CONFIRMED"]
    CLAIM -->|"wrong user / expired"| S410["403 / 410"]

    LUA -->|"XADD orders:stream"| DBS
    CLAIM -->|"XADD orders:stream"| DBS

    subgraph Async["Asynchronous Background Workers (or EMBED_WORKERS=true)"]
        direction LR
        AR["autoReclaimWorker (Polls holds:expiry every 2s)"]
        DBS["dbSyncWorker + syncService (Group: dbSyncers + XAUTOCLAIM)"]
    end

    R202 -->|"PUBLISH order:events"| PS["Redis Pub/Sub order:events"]
    R200 -->|"PUBLISH order:events"| PS
    AR -->|"PUBLISH order:events (order:expired)"| PS
    PS --> SIO["socketService (Socket.IO + Redis adapter)"]
    SIO -->|"emit to room:user_{id}"| C

    AR -->|"reclaim_hold.lua → INCR stock + SREM buyer + XADD OrderExpired"| REDIS[("Redis 7 (Stock · Holds · Stream · Pub/Sub)")]
    DBS -->|"Bulk UPSERT (50 rows or 500ms, pool max 10)"| PG[("PostgreSQL 16 / Neon DB")]
```

---

## Order Lifecycle & Race Prevention

```mermaid
sequenceDiagram
    autonumber
    actor User
    participant API as Express API
    participant Redis as Redis (Lua + Stream + Holds)
    participant Workers as Workers (Reclaim / DBSync)
    participant DB as PostgreSQL 16

    User->>API: POST /api/orders/checkout (Bearer JWT, X-Idempotency-Key)
    API->>API: Verify Bearer JWT (401 if invalid)
    API->>Redis: Token-bucket Lua check (per-IP & per-user) → 429 + Retry-After if empty
    API->>Redis: SET idempotency:{userId}:{key} NX EX 30 (heartbeat lease)
    API->>Redis: EVALSHA reserve_stock.lua (Redis TIME clock)
    alt Same idempotency key already reserved (API crash before HTTP cache)
        Redis-->>API: EXISTING (original orderId, no second DECR)
        API-->>User: 202 Accepted (same orderId)
    else Stock == 0 or User Already Reserved
        Redis-->>API: SOLD_OUT / ALREADY_RESERVED
        API-->>User: 409 Conflict (Immediate)
    else Stock > 0
        Redis-->>API: RESERVED (DECR stock + SADD buyer + SET hold + ZADD holds:expiry + XADD OrderReserved + SET reservation)
        API->>Redis: PUBLISH order:events (order:reserved)
        API-->>User: 202 Accepted (orderId, holdExpiresAt) + WS order:reserved
    end

    Workers->>Redis: XREADGROUP dbSyncers (50 rows or 500ms)
    Workers->>DB: Bulk ON CONFLICT (id) DO UPDATE (skips deleted items)

    alt User Pays Within Hold TTL
        User->>API: POST /api/orders/:id/pay (Bearer JWT, no idempotency key needed)
        API->>Redis: EVALSHA claim_hold.lua (verify owner + expiry, DEL hold, ZREM, XADD OrderConfirmed)
        API->>Redis: PUBLISH order:events (order:confirmed)
        API-->>User: 200 OK (CONFIRMED) + WS order:confirmed
    else Hold Expires (Timeout)
        Workers->>Redis: ZRANGEBYSCORE holds:expiry 0 now → reclaim_hold.lua
        Workers->>Redis: DEL hold + ZREM holds:expiry + INCR stock + SREM buyer + XADD OrderExpired
        Workers->>Redis: PUBLISH order:events (order:expired)
        Redis-->>API: Pub/Sub message → socketService
        API-->>User: WS order:expired (room:user_{id})
    end
```

---

## Why Not Just Use a Database?

| Architecture | Race Conditions | DB Load at Burst | Inventory on Crash |
|---|---|---|---|
| Traditional SQL (`SELECT FOR UPDATE`) | Row lock contention | Connection pool saturation | Consistent |
| Redis atomic only (sync DB write) | Prevented | DB still in hot path | Ghost items |
| **RushLock (Redis Lua + Streams + Write-Behind)** | Prevented | Bounded (3–10 connections) | Stream `XAUTOCLAIM` + idempotency leases |

---

## Measured Benchmark & Verification Proofs

Measured locally on the Docker Compose stack (`app` + `db-sync-worker` + `reclaim-worker` + `redis` + `postgres`), seeding `totalStock = 100` and firing **10,000 unique checkout requests across 200 concurrent keep-alive connections** (`RATE_LIMIT_PER_SECOND=10000`, `x-dev-user-id` auth mode):

| Metric | Measured Result |
|---|---|
| Ingest throughput (`docker compose` single `app`) | **3,334 req/s** avg (**4,979 req/s** peak, `3.03s` total) |
| Latency p50 / p97.5 / p99 | **39 ms / 53 ms / 170 ms** |
| Host single-process benchmark (`node src/server.js`) | **5,000 req/s** (`p50 31 ms`, `p97.5 71 ms`, `p99 73 ms`) |
| Orders created (`2xx`) | **100 / 100** |
| Rejected (`4xx SOLD_OUT`) | **9,900 / 10,000** |
| Server errors (`5xx`) | **0** |
| Oversold units (`npm run verify`) | **0** (`redis_stock (0) + active_orders (100) = 100`, 0 duplicate keys) |
| PostgreSQL active connections (`pg_stat_activity`) | **3** |
| Integration test suite (`npm test`) | **16 tests in suite** (14 / 14 passed before admin stock edit & demo mode tests were added) |

> **Latency percentile note:** `backend/benchmark/load-test.js` reads Autocannon's `p97_5` (97.5th percentile) and prints it labeled `p95`, so this README and the Engineering page use the exact `p97.5` name.
>
> **Why single API server instead of Nginx + multi-replica locally?** We benchmarked both side-by-side (`10,000` requests, `200` connections): Nginx + 2 containers delivered `5,002 req/s` (`p97.5 98 ms`, `p99 245 ms`), whereas a single Node process delivered `5,000 req/s` with **>3x lower tail latency** (`p97.5 71 ms`, `p99 73 ms`) and aligns directly with Render + Redis KV + Neon DB deployment (`EMBED_WORKERS=true`).

---

## Tech Stack

| Layer | Technology |
|---|---|
| Frontend | React + TypeScript + Vite |
| API | Node.js + Express |
| In-Memory Core | Redis 7 — Lua scripts + Streams + Sorted Sets + Pub/Sub |
| Real-Time | Socket.IO + `@socket.io/redis-adapter` |
| Database | PostgreSQL 16 (or Neon DB in production) |
| Validation | Zod |
| Load Testing | Autocannon |
| Infrastructure | Docker Compose (5 services locally) / Render Blueprint (`render.yaml`, `EMBED_WORKERS=true`, `DEMO_MODE=true`) + Vercel (`frontend/vercel.json`) |

---

## Quick Start

**Prerequisites:** Docker + Docker Compose

```bash
# 1. Clone
git clone https://github.com/georgejosephcodes/RushLock.git
cd RushLock

# 2. Configure
cp backend/.env.example backend/.env
# Create backend/.env.local with localhost:5433 / localhost:6380 for host scripts & tests:
#   DATABASE_URL=postgresql://rushlock:rushlock@localhost:5433/rushlock
#   REDIS_URL=redis://localhost:6380

# 3. Boot everything (app, db-sync-worker, reclaim-worker, Redis, Postgres)
docker compose up -d --build
```

```bash
# 4. Start the frontend (Node 20.19+)
cd frontend && npm install && npm run dev
```

**Visit `http://localhost:5173`** — live operations, concurrency simulator, reservation script walkthrough, system map and engineering page. The Admin page edits stock and deletes items, simulations and their orders. It asks for `SECURITY_CODE` from `backend/.env` (optional with no built-in default — unset disables the Admin page, and `backend/.env.example` uses `enter-your-code`; change it before exposing the API). See [frontend/README.md](frontend/README.md).

---

## Running Tests & Benchmarks

```bash
cd backend

# 1. Run full integration suite (16 tests: races, idempotency, JWT, token bucket, XAUTOCLAIM, shutdown, admin, demo mode)
npm test

# 2. Seed a benchmark item (ensure RATE_LIMIT_PER_SECOND=10000 in .env for load testing)
ITEM_ID=$(curl -sf -X POST http://localhost:8080/api/items \
  -H "Content-Type: application/json" \
  ${ADMIN_TOKEN:+-H "x-admin-token: $ADMIN_TOKEN"} \
  -d '{"title":"Benchmark Drop","priceCents":100,"totalStock":100,"saleStartAt":"2026-01-01T00:00:00Z"}' \
  | node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>console.log(JSON.parse(d).id))")

# 3. Fire 10,000 checkout requests across 200 concurrent connections
ITEM_ID="$ITEM_ID" npm run benchmark

# 4. Verify zero overselling, inventory conservation & zero duplicate orders
ITEM_ID="$ITEM_ID" TOTAL_STOCK=100 npm run verify
```

---

## API Reference

| Method | Endpoint | Auth | Description |
|---|---|---|---|
| `GET` | `/api/items` | None | List all items |
| `POST` | `/api/items` | `x-admin-token` (required in prod) | Create + seed item (admin) |
| `POST` | `/api/orders/checkout` | `Authorization: Bearer <jwt>` (`x-dev-user-id` dev fallback) | Atomic reserve (1/user cap) — returns 202 or 409 |
| `POST` | `/api/orders/:id/pay` | `Authorization: Bearer <jwt>` (`x-dev-user-id` dev fallback) | Confirm payment, clear hold |
| `GET` | `/api/metrics` | None | Live Redis stock, pending holds, DB order counts & stream length |
| `POST` | `/api/admin/session` | `x-access-code` (`SECURITY_CODE`) | Open a one-hour admin session |
| `GET` | `/api/admin/items` | Admin session | Items with stock and order counts |
| `POST` | `/api/admin/items/delete` | Admin session | Permanently delete items with their orders, holds and stream entries |
| `POST` | `/api/admin/items/:id/stock` | Admin session | Set an item's total units; held and sold units cannot be removed |
| `GET` | `/api/admin/security` | Admin session | Protections and configuration of this instance, without secret values |
| `POST` | `/api/demo/runs` | None, `DEMO_MODE=true` only | Create a simulated item and a token for its buyers |
| `POST` | `/api/demo/checkout` | Demo token | Send the run's checkouts at once, streamed as NDJSON |
| `GET` | `/health` | None | Instance health check (`/` redirects here) |

**Required header on checkout:**
```
X-Idempotency-Key: <client-generated-uuid>
```

**WebSocket events** (Socket.IO — authenticates via `auth.token` / Bearer JWT when `JWT_SECRET` is set; accepts demo tokens for that run's buyers):
```js
socket.emit('subscribe', { userId: 'usr_xxx' })
// Receives:
// order:reserved  → { orderId, itemId, expiresAt }
// order:confirmed → { orderId, confirmedAt }
// order:expired   → { orderId, reason }
```

---

## Key Engineering Decisions

**1. Synchronous holds inside `reserve_stock.lua` + Redis `TIME` clock**
Creating `hold:{orderId}` and `holds:expiry` inside the same Lua transaction as stock decrement eliminates the race where an immediate `/pay` right after `202` could hit `410`. The hold key TTL exceeds the deadline by 1 hour (`holdTtl + 3600`) so a late reclaim still knows which item to restock, and using `redis.call('TIME')` inside all Lua scripts avoids Node clock skew.

**2. Sorted set (`holds:expiry`) for expiry, not keyspace notifications**
Redis keyspace notifications drop events on reconnect. Polling `holds:expiry` every 2s via `autoReclaimWorker` is durable — expired holds stay until `reclaim_hold.lua` atomically increments stock and removes the buyer from `item:{itemId}:buyers`.

**3. Write-Behind batching + `XAUTOCLAIM` crash recovery**
`dbSyncWorker` flushes on 50 records **or** 500ms elapsed using idempotent `ON CONFLICT (id) DO UPDATE` with batch deduplication (skipping orders for items deleted by an admin), capping `pg` pool connections (`max: 10`) and reclaiming stuck PEL entries via `XAUTOCLAIM`.

**4. Single-service Render deployment (`EMBED_WORKERS=true`) + Vercel frontend**
For free-tier PaaS (Render web service + Redis KV + Neon PostgreSQL), `server.js` forks `dbSyncWorker` and `autoReclaimWorker` as child processes and waits for clean drain on `SIGTERM`. `CORS_ORIGIN` allows the Vercel frontend (`frontend/vercel.json`). `DEMO_MODE=true` lets visitors run the simulator: each run gets its own item and a token that works only for that item (capped at 1–100 units, 1–200 buyers, 1–100 concurrency, 5–600s hold, one burst per run, and rate-limited per IP).

---

## Project Structure

```
backend/
├── src/
│   ├── server.js                ← Entry point (+ optional EMBED_WORKERS)
│   ├── config/                  ← env, redis, db singletons
│   ├── routes/                  ← checkout, payment, items, metrics, admin, demo
│   ├── controllers/             ← checkout, payment, items, admin, security, demo
│   ├── middleware/              ← auth (JWT), admin, adminSession, cors, idempotency, rateLimiter
│   ├── services/                ← redisService, streamService, syncService, stockService, cleanupService, socketService
│   ├── workers/                 ← autoReclaimWorker, dbSyncWorker
│   └── scripts/                 ← reserve_stock.lua, claim_hold.lua, reclaim_hold.lua, token_bucket.lua, delete_items.lua, adjust_stock.lua
├── benchmark/                   ← Autocannon 10k requests, zero-oversell assertion
├── tests/rushlock.test.js       ← 16 Jest integration tests
├── sql/init.sql                 ← PostgreSQL schema
└── Dockerfile
frontend/
├── src/                         ← React app (pages, components, lib)
├── dev/checkoutRelay.ts         ← Development-only relay for concurrent simulations
├── vercel.json                  ← SPA rewrite config for Vercel
└── README.md                    ← Frontend setup, simulator & hosting docs
docker-compose.yml               ← Local stack
render.yaml                      ← Render single-service + KV blueprint
```
