# ZeroSum Platform

ZeroSum is a 1v1 tactical FPS built in Unreal Engine 5.5. The game and React dashboard share accounts, ranked rules and player history. Fastify handles matchmaking and match telemetry. Valkey holds the queue and live leaderboard. PostgreSQL stores results and ratings.

- [Live dashboard at zerosum-platform.pages.dev](https://zerosum-platform.pages.dev/) on Cloudflare Pages
- [Game releases](https://github.com/Bhavvesh0104/zerosum-releases) | [Windows Shipping v0.1.3](https://github.com/Bhavvesh0104/zerosum-releases/releases/tag/v0.1.3)
- [API readiness at zerosum-api-7eyn.onrender.com/health/ready](https://zerosum-api-7eyn.onrender.com/health/ready) on Render in Singapore. The first request after idle may take 30 to 50 seconds on the free tier.
- [Architecture and measurements](ARCHITECTURE.md) | [UE5.5 HTTP contract](docs/ue5-api-contract.md)

## Windows client and local development

[zerosum-releases](https://github.com/Bhavvesh0104/zerosum-releases) hosts the Unreal Engine 5.5 Windows Shipping builds. [Download v0.1.3 for Windows](https://github.com/Bhavvesh0104/zerosum-releases/releases/download/v0.1.3/ZeroSum-Win64-v0.1.3.zip) to play. The client is preconfigured for the [live production platform](https://zerosum-platform.pages.dev/).

The game sends `X-Client-Version: 0.1.3` with every API request. The API checks the minimum version on UE5 auth, ranked matchmaking and client reports. A missing, malformed or older version returns HTTP 426 with an update message and a download link. Browser sign-in and dedicated server submissions skip this check. The API enforces a floor of `0.1.3` even if Render still specifies `0.1.2`. A malformed value prevents startup. Publish and verify the Windows archive before deploying the API and website.

Clone this repository to run the web frontend, Fastify API, PostgreSQL, Valkey and tests locally. The client source is private because it contains third-party assets and EOS credentials. You cannot rebuild the packaged client from this repository or point it at a self-hosted backend.

## How a ranked match works

1. Fastify checks the active game session. Signing in on another PC replaces the previous game session and leaves the browser signed in. One atomic Valkey Lua script checks heartbeats, widens the rating window as players wait, removes both players from the queue, and creates a match ticket. A cancellation that arrives after pairing returns the assignment. The assigned host publishes an Epic Online Services (EOS) join code.
2. Both clients report the outcome with Bearer tokens. The game binary never embeds the HMAC signing secret. Conflicting reports leave ratings unchanged. A client retry after the grace period without a host report also ends in a dispute. If the client never reports, the host can retry after 15 seconds. The API keeps a client win that the host reported. A host-only draw ends in a dispute without changing ratings or stats. A host-only win counts as a client forfeit. Dedicated servers use a separate HMAC-signed ingestion path.
3. Drizzle locks players in deterministic UUID order inside a PostgreSQL transaction protected by an idempotency key. Rating changes depend on rank, round margin and a limited adjustment for kills. Normal transfers conserve ranked rating points. A forfeit costs the leaver up to 8 extra points.
4. Valkey sorted sets supply global ranks and player counts. PostgreSQL supplies player details and handles fallback reads. After a failed ladder update, the API uses stored ratings to repair the affected entries on a subsequent rank or page request. Match history uses `(played_at, id)` keyset pagination.

The dashboard uses React 19, TanStack Query and Tailwind. Cloudflare Pages Functions proxy `/api/*` and `/health/*`. The browser keeps access JWTs in memory and uses rotating same-origin `HttpOnly` refresh cookies. The proxy replaces caller-supplied IP headers before forwarding requests.

## Production stack

| Layer | Technology |
| --- | --- |
| Web & same-origin proxy | React 19, Vite, TanStack Query, Tailwind CSS on Cloudflare Pages + Pages Functions |
| API | Node 24, TypeScript, Fastify 5, Drizzle ORM, Argon2id on Render (Docker) |
| Datastores | Neon (PostgreSQL 16) / Upstash (TLS Redis / Valkey-compatible) |
| Verification | GitHub Actions CI and Vitest, including integration tests against real PostgreSQL 16 and Valkey 8 (zero database or cache mocks) |

## Local measurements

The local Docker benchmark used PostgreSQL 16 and Valkey 8 with 50,000 players, 250,000 matches and 500,000 player stat rows. The history timings are single query executions. The ingestion run excluded the rank lookup. See [measurement conditions and reproduction](ARCHITECTURE.md#local-measurements).

| History `EXPLAIN ANALYZE` | Execution (ms) | Shared hits | Shared reads |
| --- | ---: | ---: | ---: |
| Without composite index | 24.831 | 5,492 | 326 |
| With composite index | 0.291 | 46 | 5 |

| k6 workload (30 s each) | VUs | Requests | HTTP p95 (ms) | Requests/s |
| --- | ---: | ---: | ---: | ---: |
| PostgreSQL `ROW_NUMBER()` | 100 | 6,412 | 518.41 | 210.5 |
| Valkey + PostgreSQL | 100 | 23,922 | 159.08 | 795.9 |
| HMAC match ingestion | 20 | 10,073 | 82.12 | 335.3 |

All three runs recorded 0% failed requests and a 100% check pass rate. Run load tests only against isolated local stores.

## Local quick start

Use Node 24, pnpm 10.34.10, and Docker Compose. Copy `.env.example` to `.env` at the repository root and generate independent 64-character hex secrets for `JWT_SECRET` and `HMAC_SECRET` (`node -p "crypto.randomBytes(32).toString('hex')"`).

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

### Run checks and build the API image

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
| EOS and email on Render | Set `OIDC_ISSUER` to the HTTPS API origin, `OIDC_AUDIENCE=zerosum-eos`, secret `OIDC_PRIVATE_KEY` to a persistent RSA PEM, secret `BREVO_API_KEY` and verified `BREVO_SENDER_EMAIL`. See [.env.example](.env.example) and [Epic setup](docs/ue5-api-contract.md#eos-connect-identity). Pause match writes through the Stage 1 migration and API cutover. |
| Render | Build from repository root using `apps/api/Dockerfile`. Set datastore URLs, independent 32+ char `JWT_SECRET`, `HMAC_SECRET`, and `PROXY_SHARED_SECRET`, plus `NODE_ENV=production`, `HOST=0.0.0.0`, `MIN_CLIENT_VERSION=0.1.3`, `COOKIE_SAME_SITE=lax`, `TRUST_PROXY_HOPS=1`, and `CORS_ORIGIN` set to the exact HTTPS Pages origin (no trailing slash). Use Render's injected `PORT`. |
| Cloudflare Pages | Set root directory to `apps/web`, build command to `pnpm build`, output directory to `dist`, and include sibling `functions/`. Set runtime variable `API_ORIGIN` to the Render origin (no path), runtime secret `PROXY_SHARED_SECRET` matching Render, and build-time `VITE_PRIVACY_CONTACT_EMAIL` for `/privacy`. Leave `VITE_API_BASE_URL` unset. |

Keep `TRUST_PROXY_HOPS=0` (default) when exposing Fastify directly. Cloudflare Pages Functions strip caller-supplied attribution headers and forward `CF-Connecting-IP` with `PROXY_SHARED_SECRET` for authentication. Fastify falls back to the request IP if the headers are missing or invalid. Never expose secrets through `VITE_*` variables.

</details>
