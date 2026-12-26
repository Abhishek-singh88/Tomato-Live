# Tomato Live Backend

Order dispatch and live tracking backend built with **Node.js + TypeScript + Fastify + PostgreSQL + Redis + BullMQ**.

## Architecture

```mermaid
flowchart LR
  C[Customer / Restaurant / Rider] --> API[Fastify HTTP API]
  API --> PG[(PostgreSQL)]
  API --> R[(Redis GEO + TTL + Pub/Sub)]
  API -->|READY order| Q[BullMQ Dispatch Queue]
  Q --> W[Async Dispatch Worker]
  W --> PG
  W --> R
  R -->|SSE| T[GET /api/orders/:id/track]
```

## Quick Start

1. **Start infrastructure**:
   ```bash
   docker compose up -d
   ```
2. **Configure environment**:
   ```bash
   cp .env.example .env
   ```
3. **Install & run**:
   ```bash
   npm install
   npm run dev
   ```
4. **OpenAPI docs**: `http://localhost:3000/docs`

## Required Environment Variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `DATABASE_URL` | `postgres://tomato:tomato@localhost:5432/tomato_live` | PostgreSQL connection string |
| `REDIS_URL` | `redis://localhost:6379` | Redis connection string |
| `JWT_SECRET` | `dev_tomato_live_jwt_secret_change_me` | Signing key for role-based JWTs |
| `PAYMENT_WEBHOOK_SECRET` | `whsec_aiopen_r2_test` | HMAC-SHA256 secret for payment webhooks |
| `PAYMENT_WEBHOOK_TOLERANCE_SECONDS` | `300` | Replay window (±seconds) for `X-Signature` |
| `ENABLE_EVAL_ACTORS` | `true` (in `.env.example`) | Enables `POST /api/eval/actors` |
| `OFFER_TIMEOUT_SECONDS` | `30` | Dispatch offer expiry timeout |
| `RIDER_OFFLINE_SECONDS` | `60` | Rider heartbeat TTL before going offline |
| `OPENAI_API_KEY` | *(optional)* | Enables OpenAI tool-calling for `/api/support/ask` |

## API Contract

### Auth & Eval
- `POST /api/auth/register`, `POST /api/auth/login`, `GET /api/auth/me`
- `POST /api/eval/actors` (gated by `ENABLE_EVAL_ACTORS=true`)

### Orders & Payments
- `POST /api/orders` (requires `Idempotency-Key` header)
- `GET /api/orders/:id` (always returns `id`, `status`, `total`, plus `events`)
- `POST /api/orders/:id/status` (`PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED` + cancellation rules)
- `POST /api/payments/webhook` (`X-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`)

### Locations & Dispatch
- `POST /api/riders/:id/location` (high-frequency GPS pings every ~5s)
- `GET /api/riders/:id/offers` → `{"offers": [{"offer_id", "order_id"}]}`
- `POST /api/riders/:id/offers/:offerId/accept` (atomic row-locked accept)

### Live Tracking (SSE)
- `GET /api/orders/:id/track` (supports `Authorization: Bearer <token>` or `?token=<jwt>`)
- Events emitted:
  - `snapshot`: initial status, rider location, distance, and `eta_seconds`
  - `location`: live rider coordinates and updated `eta_seconds`
  - `status`, `rider_assigned`, `payment`, `offer_sent`
  - Heartbeat comment `: ping` every 15s

### AI Support
- `POST /api/support/ask` — answers using real DB/Redis read-only tools (`get_order_status`, `get_order_timeline`, `get_rider_location_and_eta`, `get_dispatch_attempts`) and returns a structured `delay_reason` for ops. Never invents an order status.

## Testing & Simulation

```bash
# Build
npm run build

# Unit tests (no DB/Redis required)
NODE_ENV=test npm test

# Full integration tests (requires running Postgres + Redis)
RUN_INTEGRATION_TESTS=true NODE_ENV=test npm test

# Load simulator (100 moving riders, 200 orders)
API_BASE_URL=http://localhost:3000 npm run simulate
```

## Walkthrough Notes

1. **How double assignment is prevented**:
   Offer acceptance runs inside a single PostgreSQL transaction with consistent row-level lock ordering (`dispatch_offers → orders → riders` via `SELECT ... FOR UPDATE`). It verifies `orders.assigned_rider_id IS NULL` and `riders.active_orders_count < riders.capacity`, backed by a database `CHECK (active_orders_count <= capacity)` constraint. Competing pending offers for the same order are immediately marked `CANCELLED`.

2. **What happens when a rider accepts after the 30s timeout**:
   A BullMQ delayed job (`expire_offer`) marks unaccepted offers `EXPIRED` at 30s and re-enqueues dispatch for the next nearest rider. If a rider hits `/accept` after `expires_at` (even before the delayed job runs), the transaction detects `expires_at <= NOW()`, marks the offer `EXPIRED`, triggers re-dispatch, and returns `410 Gone (OFFER_EXPIRED)`.

3. **How location writes scale**:
   Every 5s ping uses a single Redis pipeline (`GEOADD riders:geo`, `ZADD riders:seen`, `SETEX rider:alive:<id> 60 1`) for O(log N) geospatial indexing and automatic 60s offline expiry. Postgres receives only a primary-key update of the latest coordinates. Live tracking fans out through **one multiplexed Redis Pub/Sub subscriber** shared across all SSE connections.
