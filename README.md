# Tomato Live - order dispatch and live tracking backend

Node.js + TypeScript (Fastify), PostgreSQL, Redis (GEO). India AI Open, Round 2.
Interactive API docs: `GET /docs` (OpenAPI at `/openapi.json`).

## 1. Quick start (Docker, one command)

```bash
unzip tomato-live.zip && cd tomato-live
docker compose up --build
# API on http://localhost:3000   docs on http://localhost:3000/docs   health: /health
```

## 2. Run without Docker

Requirements: Node 20+, PostgreSQL 14+, Redis 6.2+ (needs `GEOSEARCH`).

```bash
npm install
cp .env.example .env        # adjust DATABASE_URL / REDIS_URL if needed
# create the database once:  createdb tomato   (or use the user/db in .env.example)
export $(grep -v '^#' .env | xargs)
npm run dev                 # watch mode        (production: npm run build && npm start)
```
Tables are created automatically on startup. A worker for dispatch runs inside the same process.

## 3. Test, simulate

```bash
npm test                    # integration tests (needs Postgres + Redis running)
EVAL_HOOKS=true npm run dev # terminal 1
npm run simulate            # terminal 2: 100 riders, 300 orders in 2 min, prints PASS/FAIL
# shorter: SIM_SECONDS=40 SIM_ORDERS=120 npm run simulate
```

## 4. Test logins (seeded when SEED_DEMO=true)

| Role | Email | Password |
|---|---|---|
| customer | customer@demo.com | Passw0rd! |
| restaurant | restaurant@demo.com | Passw0rd! |
| rider | rider@demo.com | Passw0rd! |
| admin | admin@tomato.test (`ADMIN_EMAIL`) | Admin@12345 (`ADMIN_PASSWORD`) |

## 5. Try the full flow with curl

```bash
B=http://localhost:3000
login(){ curl -s $B/api/auth/login -H 'content-type: application/json' -d "{\"email\":\"$1\",\"password\":\"Passw0rd!\"}" | python3 -c 'import sys,json;d=json.load(sys.stdin);print(d["token"]+" "+d["user"]["id"])'; }
read CT CID < <(login customer@demo.com); read RT RID < <(login restaurant@demo.com); read DT DID < <(login rider@demo.com)

# rider goes online near the restaurant
curl -s -X POST $B/api/riders/$DID/location -H "authorization: Bearer $DT" -H 'content-type: application/json' -d '{"lat":28.361,"lng":79.421}'

# customer places an order (idempotent on the header)
OID=$(curl -s $B/api/orders -H "authorization: Bearer $CT" -H 'content-type: application/json' -H 'Idempotency-Key: my-order-0001' \
  -d "{\"restaurant_id\":\"$RID\",\"items\":[{\"name\":\"Paneer\",\"qty\":2,\"price\":150}],\"drop\":{\"lat\":28.37,\"lng\":79.43}}" | python3 -c 'import sys,json;print(json.load(sys.stdin)["id"])')

# pay (signed webhook), then restaurant accepts and marks ready
eval "$(node scripts/sign-webhook.mjs $OID 300)"
curl -s -X POST $B/api/orders/$OID/status -H "authorization: Bearer $RT" -H 'content-type: application/json' -d '{"status":"ACCEPTED"}'
curl -s -X POST $B/api/orders/$OID/status -H "authorization: Bearer $RT" -H 'content-type: application/json' -d '{"status":"READY"}'

# in another terminal, watch live:  curl -N "$B/api/orders/$OID/track?token=$CT"
sleep 2; curl -s $B/api/riders/$DID/offers -H "authorization: Bearer $DT"      # -> offer_id
# curl -s -X POST $B/api/riders/$DID/offers/<offer_id>/accept -H "authorization: Bearer $DT"
# then rider: status PICKED_UP, DELIVERED
curl -s $B/api/support/ask -H "authorization: Bearer $CT" -H 'content-type: application/json' -d '{"question":"Where is my order?"}'
```

## 6. Environment variables (see `.env.example`)

`DATABASE_URL`, `REDIS_URL`, `JWT_SECRET`, `WEBHOOK_SECRET` (set to `whsec_aiopen_r2_test` for the evaluation), `EVAL_HOOKS` (`true` enables `POST /api/eval/actors` and unauthenticated `GET /api/riders/:id/offers`), `SEED_DEMO`, `ADMIN_EMAIL`, `ADMIN_PASSWORD`, `OFFER_TTL_MS` (30000), `DISPATCH_RADIUS_KM` (5), `RATE_LIMIT_MAX`, `ANTHROPIC_API_KEY` / `ANTHROPIC_MODEL` (optional LLM for support), `RUN_WORKER` (set `false` to run API only).

## 7. Deploy (Render, free tier)

1. Push to a **public** GitHub repo, then Render > New > Blueprint > select the repo (`render.yaml` creates web service + Postgres + Redis with `WEBHOOK_SECRET=whsec_aiopen_r2_test` and `EVAL_HOOKS=true`).
2. Wait for deploy; open `https://<service>.onrender.com/health` in an incognito window.
3. Free instances sleep when idle: open `/health` once before submitting/testing.

## 8. Required endpoints

`POST /api/orders` (Idempotency-Key), `POST /api/orders/:id/status`, `POST /api/riders/:id/location`, `POST /api/riders/:id/offers/:offerId/accept`, `GET /api/orders/:id`, `GET /api/orders/:id/track` (SSE), `POST /api/payments/webhook`, `POST /api/support/ask`, `/docs`.
Test hooks: `POST /api/eval/actors`, `GET /api/riders/:id/offers`, webhook secret `whsec_aiopen_r2_test`, order JSON has `id`, `status`, `total`.

## 9. Feature status

| Item | Status |
|---|---|
| M1 Auth + roles (JWT), validation, one error format | Done |
| M2 Order state machine, idempotent creation | Done |
| M3 Rider locations (Redis GEO + last-seen ZSET), offline after 60s | Done |
| M4 Dispatch: nearest rider, 30s offer, next rider, no double assignment, capacity | Done |
| M5 Live tracking SSE with ETA | Done |
| M6 Signed, idempotent payment webhook | Done |
| M7 AI support with tool calls + delay classification | Done (LLM if `ANTHROPIC_API_KEY`, rule-based otherwise) |
| G1 Integration tests for dispatch races | Done (`npm test`) |
| G2 Simulator (200+ orders, 100 riders) | Done (`npm run simulate`) |
| Bonus: rate limiting | Done (per token / IP) |
| Bonus: batching 2 orders on one route, surge-aware assignment | Not done |

## 10. AI usage log (fill in honestly before submitting)

Record here which parts were generated with AI assistance, what you changed, and what you verified yourself.
The walkthrough will ask you to explain every line, so read `src/services/dispatch.ts`, `src/services/orders.ts` and `src/routes/payments.ts` until you can explain them.

| Date | Tool | What it helped with | What I reviewed / changed |
|---|---|---|---|
| 2026-12-21 | Claude | Initial scaffold: schema, dispatch worker, SSE, webhook, tests, simulator | Ran the tests and the simulator myself, deployed on Render, read through dispatch, payments and order state code. Add anything you changed or learned.|
