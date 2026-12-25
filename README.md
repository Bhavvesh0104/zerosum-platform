# ZeroSum Platform

Ranked matchmaking, match telemetry, and a live leaderboard for **ZeroSum**, a 1v1 tactical FPS built in Unreal Engine 5.5. The game client and React web dashboard share accounts, ranked rules, and player history.

- **Live Web (Cloudflare Pages):** [zerosum-platform.pages.dev](https://zerosum-platform.pages.dev/)
- **Play ZeroSum:** [Game releases](https://github.com/Bhavvesh0104/zerosum-releases) · [Windows Shipping v0.1.0](https://github.com/Bhavvesh0104/zerosum-releases/releases/tag/v0.1.0)
- **Live API (Render · Singapore):** [zerosum-api-7eyn.onrender.com/health/ready](https://zerosum-api-7eyn.onrender.com/health/ready) *(free-tier instance; first request after idle may take ~30–50s to wake)*
- **Docs:** [Architecture & measurements](ARCHITECTURE.md) · [UE5.5 HTTP contract](docs/ue5-api-contract.md)

## Game Releases

[zerosum-releases](https://github.com/Bhavvesh0104/zerosum-releases) hosts the Unreal Engine 5.5 Windows Shipping builds. [Download v0.1.0 for Windows](https://github.com/Bhavvesh0104/zerosum-releases/releases/latest/download/ZeroSum-Win64-v0.1.0.zip) to play. The client is preconfigured for the [live production platform](https://zerosum-platform.pages.dev/).

Anyone can clone this repository and run the web frontend, Fastify API, PostgreSQL, Valkey and tests locally. The game client source stays private because it contains third-party assets and EOS credentials. You cannot rebuild the packaged client from this repository or point it at a self-hosted backend.

## How a ranked match works

1. **Find an opponent.** Fastify authenticates the player. One atomic Valkey Lua script checks heartbeats, widens the ELO window with wait time, removes both players, and creates a match ticket. The assigned host publishes an Epic Online Services join code.
2. **Agree on the result.** Both clients report the outcome with Bearer auth—the game binary never embeds the HMAC signing secret. Disagreement freezes rating changes, and the host can finalize a missing-peer forfeit after a 15-second grace window. Dedicated servers use a separate HMAC-signed ingestion path.
3. **Settle once.** Drizzle locks players in deterministic UUID order inside a PostgreSQL transaction protected by an idempotency key. ZeroSum ELO v2 combines rank-sensitive K, round margin, and bounded kill influence; normal transfers conserve points while forfeits burn up to 8 extra points.
4. **Publish standings.** Valkey sorted sets serve global ranks and player counts with PostgreSQL hydration and fallback. Match history uses `(played_at, id)` keyset pagination. React 19, TanStack Query, and Tailwind render the dashboard behind Cloudflare Pages Functions (`/api/*`, `/health/*`), keeping access JWTs in memory and rotating same-origin `HttpOnly` refresh cookies with spoof-safe client IP attribution.

## Production stack

| Layer | Technology |
| --- | --- |
| Web & same-origin proxy | React 19, Vite, TanStack Query, Tailwind CSS on **Cloudflare Pages + Pages Functions** |
| API | Node 24, TypeScript, Fastify 5, Drizzle ORM, Argon2id on **Render (Docker)** |
| Datastores | **Neon** (PostgreSQL 16) · **Upstash** (TLS Redis / Valkey-compatible) |
| Verification | GitHub Actions CI, Vitest tests including integration coverage against real PostgreSQL 16 and Valkey 8 (zero DB/cache mocks) |

## Local measurements

Benchmarked on 50,000 players, 250,000 matches, and 500,000 player stat rows on local Docker PostgreSQL 16 and Valkey 8 (predating the v2 rating lookup). See [measurement conditions and reproduction](ARCHITECTURE.md#local-measurements).

| History `EXPLAIN ANALYZE` | Execution (ms) | Shared hits | Shared reads |
| --- | ---: | ---: | ---: |
| Without composite index | 24.831 | 5,492 | 326 |
| With composite index | 0.291 | 46 | 5 |

| k6 workload (30s each) | VUs | Requests | HTTP p95 (ms) | Requests/s |
| --- | ---: | ---: | ---: | ---: |
| PostgreSQL `ROW_NUMBER()` | 100 | 6,412 | 518.41 | 210.5 |
| Valkey + PostgreSQL | 100 | 23,922 | 159.08 | 795.9 |
| HMAC match ingestion | 20 | 10,073 | 82.12 | 335.3 |

All three runs recorded 0% failed requests and 100% check pass rate. Run load tests only against isolated local stores.

## Local quick start

Requires Node 24, pnpm 10.34.10, and Docker Compose. Copy `.env.example` to `.env` at the repository root and generate independent 64-character hex secrets for `JWT_SECRET` and `HMAC_SECRET` (`node -p "crypto.randomBytes(32).toString('hex')"`).

```sh
pnpm install
docker compose up -d postgres valkey
pnpm db:migrate
pnpm seed:dev
pnpm dev:api
# In a second terminal
pnpm dev:web
```

Open `http://localhost:5173`. Vite proxies API requests to port `3000`. Seeding once on an empty local `zerosum` database creates 50 players and 200 matches.

```sh
pnpm typecheck && pnpm lint && pnpm test && pnpm build
docker build -f apps/api/Dockerfile .
```

Integration tests isolate writes to `zerosum_test` and Valkey DB 15.

<details>
<summary>Self-hosting & production deployment configuration</summary>

| Service | Configuration |
| --- | --- |
| Neon | Supply the pooled PostgreSQL URL as `DATABASE_URL` and the direct URL as `DATABASE_DIRECT_URL` for migrations. Run `pnpm db:migrate` against the target environment before starting the API. |
| Upstash | Supply the TLS Redis connection string as `REDIS_URL` (`rediss://`). |
| EOS and email on Render | Set `OIDC_ISSUER` to the HTTPS API origin, `OIDC_AUDIENCE=zerosum-eos`, secret `OIDC_PRIVATE_KEY` to a persistent RSA PEM, secret `BREVO_API_KEY` and verified `BREVO_SENDER_EMAIL`. See [.env.example](.env.example) and [Epic setup](docs/ue5-api-contract.md#eos-connect-identity). Pause legacy match writes through the Stage 1 migration and API cutover. |
| Render | Build from repository root using `apps/api/Dockerfile`. Set datastore URLs, independent 32+ char `JWT_SECRET`, `HMAC_SECRET`, and `PROXY_SHARED_SECRET`, plus `NODE_ENV=production`, `HOST=0.0.0.0`, `COOKIE_SAME_SITE=lax`, `TRUST_PROXY_HOPS=1`, and `CORS_ORIGIN` set to the exact HTTPS Pages origin (no trailing slash). Use Render's injected `PORT`. |
| Cloudflare Pages | Set root directory to `apps/web`, build command to `pnpm build`, output directory to `dist`, and include sibling `functions/`. Set runtime variable `API_ORIGIN` to the Render origin (no path), runtime secret `PROXY_SHARED_SECRET` matching Render, and build-time `VITE_PRIVACY_CONTACT_EMAIL` for `/privacy`. Leave `VITE_API_BASE_URL` unset. |

Keep `TRUST_PROXY_HOPS=0` (default) when exposing Fastify directly. Behind Cloudflare Pages Functions, incoming caller-supplied attribution headers are stripped and replaced with `CF-Connecting-IP` authenticated via `PROXY_SHARED_SECRET`; missing or invalid headers fall back to Fastify's request IP. Never expose secrets through `VITE_*` variables.

</details>
