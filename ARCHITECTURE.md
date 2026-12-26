# Tomato Live — Architecture

## System Overview

```mermaid
flowchart LR
  Clients[Customers / Restaurants / Riders] --> API[Fastify HTTP API + OpenAPI]
  API --> PG[(PostgreSQL\nSource of Truth)]
  API --> R[(Redis 7\nGEO + TTL + Pub/Sub)]
  API -->|order READY| Q[BullMQ Dispatch Queue]
  Q --> W[Async Dispatch Worker\nconcurrency: 10]
  W --> PG
  W --> R
  R -->|Multiplexed Pub/Sub| SSE[GET /api/orders/:id/track]
  SSE --> Clients
  API --> AI[AI Support Module\nRead-Only Tools + Delay Classifier]
  AI --> PG
  AI --> R
```

Tomato Live runs as a single deployable Node.js + TypeScript service with cleanly separated modules:
- **HTTP API (`src/routes/*`)** — Fastify 5 with Zod validation, consistent `{ error: { code, message, details } }` error envelopes, raw body capture for HMAC webhook verification, and OpenAPI docs at `/docs`.
- **Async Dispatch Worker (`src/modules/dispatch/*`)** — BullMQ worker driven by Redis. Orders transitioning to `READY` only enqueue a job; dispatch never runs inside the HTTP request.
- **Location Store (`src/modules/locations/*`)** — Redis `GEOADD` + `ZADD` + 60-second `SETEX` heartbeat TTL for high-frequency pings (~every 5s/rider).
- **Realtime Tracking (`src/modules/tracking/hub.ts`)** — Multiplexed single Redis subscriber fanning out live `snapshot`, `location`, `status`, `rider_assigned`, `payment`, and `offer_sent` SSE events with 15s heartbeats.
- **AI Support (`src/modules/support/*`)** — Read-only tools backed by Postgres/Redis + deterministic ops `delay_reason` classification. Optional OpenAI tool-calling loop with strict grounded fallback when `OPENAI_API_KEY` is unset.

---

## Data Model (PostgreSQL)

| Table | Purpose | Key Constraints |
| --- | --- | --- |
| `users` | Accounts for `customer`, `restaurant`, `rider`, `admin` | `email UNIQUE`, role `CHECK` |
| `restaurants` | Restaurant locations (`lat`, `lng`) | FK `owner_user_id` |
| `riders` | Rider capacity, active load, online status, last coordinates | `CHECK (active_orders_count <= capacity)` |
| `orders` | Core order state, payment status, total, dropoff, delay reason | `idempotency_key UNIQUE`, status/payment `CHECK` |
| `order_events` | Immutable state transition audit trail | Indexed by `(order_id, created_at)` |
| `idempotency_keys` | Request hash + order mapping for `POST /api/orders` | `key PRIMARY KEY` |
| `payment_events` | Processed payment webhooks | `id PRIMARY KEY` (replay idempotency) |
| `dispatch_offers` | Rider offers (`PENDING`, `ACCEPTED`, `DECLINED`, `EXPIRED`, `CANCELLED`) | Partial unique index on `(order_id, rider_id) WHERE status = 'PENDING'` |

---

## Key Design Decisions & Trade-offs

### 1. Preventing Double Assignment & Enforcing Capacity
Offer acceptance (`POST /api/riders/:id/offers/:offerId/accept`) runs inside **one PostgreSQL transaction** with consistent row-level lock ordering to prevent deadlocks:
1. `SELECT ... FROM dispatch_offers WHERE id = $1 AND rider_id = $2 FOR UPDATE`
2. `SELECT ... FROM orders WHERE id = $1 FOR UPDATE`
3. `SELECT ... FROM riders WHERE id = $1 FOR UPDATE`

Inside the transaction:
- Rejects expired offers (`expires_at <= NOW()` → `410 OFFER_EXPIRED`) and triggers re-dispatch.
- Ensures `orders.assigned_rider_id IS NULL` (`409 ORDER_ALREADY_ASSIGNED`).
- Ensures `riders.active_orders_count < riders.capacity` (`409 RIDER_AT_CAPACITY`).
- Cancels all competing `PENDING` offers for the same order and increments `active_orders_count`.
- Defense-in-depth: `CHECK (active_orders_count <= capacity)` at the database layer.

### 2. Pending-Offer-Aware Fleet Load Balancing
During traffic spikes (e.g., 200 orders hitting `READY` simultaneously near 10 restaurants), naive nearest-rider queries pile all offers onto the closest 10 riders. `createNextDispatchOffer` accounts for `(active_orders_count + pending_offers_count) < capacity` and locks the chosen rider row during offer insertion, raising 15s simulator assignment rate from **10% → 99% (198/200)** with **0 double assignments** and **0 capacity violations**.

### 3. Late Accepts After 30s Timeout
Every created offer schedules a delayed BullMQ job (`expire-${offerId}`, delay 30s). If unaccepted, it atomically transitions `PENDING → EXPIRED` and re-enqueues dispatch for the next nearest rider. If a rider hits `/accept` after `expires_at` (even milliseconds before the delayed job runs), the transaction checks `expires_at <= NOW()`, marks the offer `EXPIRED`, re-enqueues dispatch, and returns `410 Gone (OFFER_EXPIRED)`.

### 4. Scaling High-Frequency Location Writes
- Each 5s rider ping runs a **single Redis pipeline**: `GEOADD riders:geo`, `ZADD riders:seen`, `SETEX rider:alive:<id> 60 1`.
- Postgres receives only a lightweight primary-key update for latest coordinates.
- A 15s background sweeper marks riders silent for >60s offline in Postgres and removes stale GEO entries.
- SSE tracking uses **one multiplexed Redis subscriber** shared across all connected clients instead of one Redis connection per customer.

### 5. Payment Security & Replay Protection
- Fastify preserves `req.rawBody` before JSON parsing.
- `POST /api/payments/webhook` validates `X-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>` with `crypto.timingSafeEqual` and a configurable tolerance window (`±300s`).
- Event idempotency is enforced with `INSERT INTO payment_events ... ON CONFLICT (id) DO NOTHING`.
- Orders cannot transition `PLACED → ACCEPTED` until `payment_status === 'SUCCEEDED'`.

### 6. Grounded AI Support
`POST /api/support/ask` authorizes access to the order first, executes 4 read-only tools (`get_order_status`, `get_order_timeline`, `get_rider_location_and_eta`, `get_dispatch_attempts`), and classifies ops `delay_reason`. When `OPENAI_API_KEY` is configured it runs OpenAI tool-calling at `temperature: 0`; otherwise it synthesizes a deterministic answer strictly from the same tool outputs. It never invents a status.

### 7. Trade-offs
- **Single deployable (API + worker)** keeps deployment simple and free-tier friendly; under higher scale, the BullMQ worker can be split into its own horizontal deployment with zero code changes to the queue contract.
- **SSE over WebSockets** avoids bidirectional framing overhead since tracking is server-to-client, works cleanly through standard HTTP proxies, and is trivial to test with `curl` or `EventSource`.
- **PostgreSQL for offer locking vs. Redis distributed locks**: Postgres transactions give strict ACID guarantees alongside relational state (`orders`, `riders`, `dispatch_offers`) without split-brain lock expiry risks.
