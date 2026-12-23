# Architecture

```mermaid
flowchart LR
  C[Customer app] -->|REST| API
  R[Restaurant] -->|REST| API
  D[Rider app] -->|REST + pings| API
  P[Payment provider] -->|signed webhook| API
  API[Fastify API] --> PG[(PostgreSQL)]
  API --> RD[(Redis GEO + last-seen)]
  W[Dispatch worker loop] --> PG
  W --> RD
  API -->|in-process bus| SSE[SSE /track]
  SSE --> C
```

The API and the dispatch worker are the same codebase; `RUN_WORKER=false` runs the API alone and the worker can be scaled as separate processes because jobs are claimed with `FOR UPDATE SKIP LOCKED`.

## Data model (PostgreSQL)
- `users(id, email, role, lat, lng, capacity)` - roles: customer, restaurant, rider, admin.
- `orders(id, customer_id, restaurant_id, rider_id, status, payment_status, total, pickup/drop coords, idempotency_key)` with `UNIQUE(customer_id, idempotency_key)`.
- `offers(id, order_id, rider_id, status OFFERED|ACCEPTED|EXPIRED|CANCELLED, expires_at)` with partial unique indexes: one OFFERED and one ACCEPTED per order.
- `dispatch_jobs(order_id, run_at, attempts, status)` - the queue; one PENDING job per order.
- `webhook_events(id)` - processed payment event ids (replay protection).
- Redis: `riders:geo` (GEO set of positions) and `riders:seen` (ZSET of last ping time).

## Order state machine
`PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED`, `CANCELLED` from PLACED/ACCEPTED/READY. Transitions run in a transaction with `SELECT ... FOR UPDATE`; illegal ones return 409. Restaurants accept/ready/cancel, riders pick up/deliver (only the assigned one), customers cancel before READY, admin can do any legal transition. ACCEPTED requires `payment_status = PAID`. Repeating the current status is a no-op, so retries are safe.

## Dispatch (the 20-point part)
1. Moving an order to READY inserts a `dispatch_jobs` row in the same transaction (never inside the request path of a rider or dispatch).
2. The worker claims due jobs (`SKIP LOCKED`), reads nearby riders via Redis `GEOSEARCH` ordered by distance, drops anyone whose last ping is older than 60s.
3. For each candidate, one short transaction: lock the rider row `FOR UPDATE`, count assigned active orders plus live offers, compare with capacity, then insert the offer. The row lock serialises all workers for that rider, so capacity can never be exceeded by a race.
4. The partial unique index `offers_one_active` makes it impossible for two riders to hold a live offer for the same order.
5. Accept locks the order, then the offer; it fails with 409 `OFFER_EXPIRED` if `expires_at` passed (checked with `clock_timestamp()`), and 409 `ORDER_UNAVAILABLE` if the order was taken or cancelled. `offers_one_accepted` is the final database-level guard against double assignment.
6. A sweeper turns lapsed offers into EXPIRED and re-enqueues the order, so the next-nearest rider is tried. A rider who just got an offer for that order is skipped for 60s. With no rider available the job retries every 2s.

Questions the walkthrough will ask:
- *Double assignment*: unique indexes plus order row lock on accept, described above.
- *Rider accepts after the timeout*: the offer is EXPIRED by the sweeper or rejected by the `expires_at` check, whichever comes first, and the order has already moved on to the next rider.
- *How location writes scale*: one pipelined `GEOADD + ZADD` per ping (O(log N) in Redis), no Postgres write on the hot path; the only Postgres read per ping is an indexed lookup of that rider's active orders for tracking. Next steps: cache that lookup in Redis and batch pings.

## Realtime tracking
`GET /api/orders/:id/track` is Server-Sent Events: `snapshot` on connect, then `status`, `rider_assigned`, `location` events with `eta_minutes` (haversine distance at 25 km/h, rider to restaurant to customer, or rider to customer after pickup). Events travel through an in-process emitter, which is fine for one API instance; for several instances replace it with Redis pub/sub (the emit points are `emitStatus` and the location route).

## Payments
`POST /api/payments/webhook` verifies `X-Signature: t=<unix>,v1=<hex>` as HMAC-SHA256 of `"<t>.<raw body>"` with `WEBHOOK_SECRET`, constant-time compare, timestamp tolerance 5 min (old = replay = 401). The event id is inserted in the same transaction that marks the order PAID, so a repeated id is acknowledged but never applied twice. Amount must match the order total.

## AI support
`POST /api/support/ask` exposes three read-only tools (`get_order_status`, `get_rider_location`, `get_delay_analysis`). The order id is forced to the one the caller is authorised for. With `ANTHROPIC_API_KEY` an LLM tool-use loop writes the reply and is told to answer only from tool output; without a key a deterministic answerer uses the same tools. Delay reasons come from `get_delay_analysis` (PAYMENT_PENDING, RESTAURANT_PREP_DELAY, NO_RIDER_AVAILABLE, AWAITING_RIDER_ACCEPTANCE, ...), never from the model.

## Trade-offs
- Postgres as the queue instead of BullMQ: one less moving part and transactional enqueue, at the cost of polling every 400 ms.
- Rider row lock instead of a Lua script in Redis: slower under extreme contention but correct and easy to reason about.
- In-process SSE bus: simple, single-instance. Redis pub/sub is the upgrade path.
- Not implemented: order batching on one route and surge-aware assignment (bonus).
