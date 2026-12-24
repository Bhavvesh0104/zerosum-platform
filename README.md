# ZeroSum Platform

Ranked matchmaking, match telemetry and a live leaderboard for **ZeroSum**, a 1v1 tactical FPS built in Unreal Engine 5.5. The game client and the React dashboard share accounts, ranked rules and player history.

**Web · Cloudflare Pages** — URL pending deployment

**API · Render** — URL pending deployment

[Architecture and measurements](ARCHITECTURE.md) · [UE5 integration contract](docs/ue5-api-contract.md)

## How a ranked match works

1. **Find an opponent.** Fastify authenticates the player. One Valkey Lua script checks heartbeats, widens the ELO window with wait time, removes both players and creates a ticket. The host publishes an Epic Online Services join code.
2. **Agree on the result.** Both clients report the outcome. Disagreement freezes rating changes. A host can retry after a 15-second grace period if the opponent never reports. Dedicated servers use a separate signed ingestion path.
3. **Settle once.** Drizzle locks players in UUID order inside a PostgreSQL transaction. An idempotency key protects retries. ZeroSum ELO v2 combines rank-sensitive K, round margin and bounded kill influence. Normal transfers conserve points. A forfeit burns up to eight extra points.
4. **Publish standings.** Valkey sorted sets serve ranks with PostgreSQL hydration and fallback. Match history uses a timestamp and UUID cursor. React 19, TanStack Query and Tailwind render the dashboard. Cloudflare Pages Functions forward `/api/*` and `/health/*` to Render. The browser keeps access tokens in memory and rotates its HttpOnly cookie through a shared refresh request.

## Local measurements

Pass 2 used 50,000 players, 250,000 matches and 500,000 player stat rows on local Docker PostgreSQL 16 and Valkey 8. These historical results predate the v2 rating lookup. See [measurement conditions and reproduction](ARCHITECTURE.md#local-measurements).

| History EXPLAIN ANALYZE | Execution (ms) | Shared hits | Shared reads |
| --- | ---: | ---: | ---: |
| Without composite index | 24.831 | 5,492 | 326 |
| With composite index | 0.291 | 46 | 5 |

| k6 workload, 30 seconds each | VUs | Requests | HTTP p95 (ms) | Requests/s |
| --- | ---: | ---: | ---: | ---: |
| PostgreSQL ROW_NUMBER | 100 | 6,412 | 518.408785 | 210.51603639723774 |
| Valkey + PostgreSQL | 100 | 23,922 | 159.08010000000002 | 795.9496894581757 |
| HMAC match ingestion | 20 | 10,073 | 82.12179999999995 | 335.2971891307323 |

All three runs recorded zero failed requests and 100% of checks passed. Run load tests only against isolated local stores.

## Local quick start

Use Node 24, pnpm 10.34.10 and Docker Compose. For a fresh checkout, copy `.env.example` to `.env` at the repository root. Generate independent values for `JWT_SECRET` and `HMAC_SECRET` by running `node -p "crypto.randomBytes(32).toString('hex')"` twice.

```sh
pnpm install
docker compose up -d postgres valkey
pnpm db:migrate
pnpm seed:dev
pnpm dev:api
# In a second terminal
pnpm dev:web
```

Open [localhost:5173](http://localhost:5173) to match the configured browser origin. Vite forwards API calls to port 3000. Seed once on an empty local `zerosum` database with Valkey DB 0. This creates 50 players and 200 matches. Register a new account to try the personal standings view.

Run `pnpm typecheck`, `pnpm lint`, `pnpm test` and `pnpm build` from the root. Integration tests reset only `zerosum_test` and Valkey DB 15. Build the API image with `docker build -f apps/api/Dockerfile .`.

## Deployment settings

| Service | Configuration |
| --- | --- |
| Neon | Supply the pooled PostgreSQL URL as `DATABASE_URL` and the direct URL as `DATABASE_DIRECT_URL` for migrations. Run `pnpm db:migrate` with the target environment before starting the API. |
| Upstash | Supply the TLS Redis connection string as `REDIS_URL` (`rediss://`). |
| Render | Use the repository root and `apps/api/Dockerfile`. Set the datastore URLs, independent `JWT_SECRET` and `HMAC_SECRET` values (32+ characters), `NODE_ENV=production`, `HOST=0.0.0.0`, `COOKIE_SAME_SITE=lax` and `CORS_ORIGIN` equal to the exact HTTPS Pages origin without a trailing slash. Use the assigned `PORT`. Set `TRUST_PROXY_HOPS=1` behind Render ingress. For Pages forwarding, set an independent random `PROXY_SHARED_SECRET` (32+ characters). |
| Cloudflare Pages | Project root `apps/web`, build with `pnpm build` there, output `dist`. Include the sibling `functions/` directory. Set the Functions runtime variable `API_ORIGIN` to the HTTPS Render origin without a path. Store the matching `PROXY_SHARED_SECRET` as a Functions runtime secret. Leave `VITE_API_BASE_URL` empty. Set `VITE_PRIVACY_CONTACT_EMAIL` at build time for the public deletion contact. |

Keep `TRUST_PROXY_HOPS=0` (default) for direct connections. Use one hop only when the ingress appends the actual connecting IP to the right of `X-Forwarded-For` and the application port cannot be reached around it. Verify that behavior on Render. Pages replaces caller-supplied ZeroSum forwarding headers with the Cloudflare visitor IP and shared secret. Missing or invalid credentials or addresses fall back to Fastify's request IP.

Keep credentials out of the web build. Publish the deployment links above and verify the deletion contact on `/privacy` before public review.
