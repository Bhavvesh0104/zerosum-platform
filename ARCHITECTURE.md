# ZeroSum ranked platform

Fastify runs the API on Node 24. PostgreSQL 16 owns accounts, ratings, history and match idempotency. Valkey 8 holds the leaderboard, queue, short-lived EOS tickets and peer reports. The API uses a ten-connection PostgreSQL pool and a shared ioredis connection.

## Data model

```mermaid
erDiagram
    players ||--o{ refresh_tokens : owns
    players ||--o{ matches : player_a
    players ||--o{ matches : player_b
    players o|--o{ matches : wins
    players ||--o{ player_match_stats : records
    players ||--o{ player_stats : aggregates
    matches ||--|{ player_match_stats : contains
    players {
        uuid id PK
        varchar username UK
        varchar email UK
        text password_hash
        boolean email_2fa_enabled
        varchar eos_puid UK
        int elo_rating
        int wins
        int losses
        timestamptz created_at
    }
    refresh_tokens {
        uuid id PK
        uuid player_id FK
        uuid family_id
        text token_hash UK
        timestamptz expires_at
        timestamptz revoked_at
        timestamptz created_at
    }
    matches {
        uuid id PK
        varchar idempotency_key UK
        uuid player_a_id FK
        uuid player_b_id FK
        uuid winner_id FK
        varchar mode
        varchar result
        int winner_score
        int loser_score
        varchar map_name
        int duration_sec
        jsonb metadata
        timestamptz played_at
    }
    player_match_stats {
        uuid match_id PK,FK
        uuid player_id PK,FK
        int kills
        int deaths
        int headshots
        int elo_before
        int elo_after
        int elo_delta
        timestamptz played_at
    }
    player_stats {
        uuid player_id PK,FK
        varchar map_name PK
        varchar weapon PK
        int games
        int wins
        int losses
        bigint kills
        bigint deaths
        bigint headshots
    }
```

## Identity and email

The [UE contract](docs/ue5-api-contract.md) lists the routes and Epic registration fields. Only HS256 access JWTs authorize player APIs. POST `/api/v1/auth/oidc/token` and `/api/v1/auth/oidc/guest` issue five-minute RS256 EOS Connect ID tokens. EOS verifies them against `/.well-known/jwks.json`. Each guest gets a random subject with no database writes. Set `OIDC_ISSUER`, `OIDC_AUDIENCE` and a persistent secret `OIDC_PRIVATE_KEY` on Render. A key replacement changes the published kid and can interrupt outstanding logins while keys are cached.

Password reset, 2FA changes and login verification share a ten-minute Valkey challenge. Each code has a purpose-bound HMAC and five attempts. Lua handles one-time consumption. A binding to the password hash and 2FA flag is rechecked under the player lock before issuing sessions or changing credentials. Reset revokes every refresh family in that transaction. Reset requests acknowledge before lookup and send asynchronously in-process. A restart can lose a pending delivery. Existing access JWTs expire normally.

Production sends through [Brevo REST](https://developers.brevo.com/reference/send-transac-email) with secret `BREVO_API_KEY` and verified `BREVO_SENDER_EMAIL`. Valkey limits sends per address and caps the shared budget at 300 attempts per 24-hour window. Development and tests use a bounded in-memory inbox. Never log codes, tokens or private keys.

## Rules and ratings

`GET /api/v1/config/ranked` publishes the maps, rules and weapon table for five minutes. The SHA-256 version covers the compact UTF-8 JSON of the response fields in publication order, excluding `configVersion`. Weapon distances are in meters. The same rules and map pool drive matchmaking.

A ranked match lasts up to three rounds. Each round ends at five kills or 180 seconds. The first player to win two rounds wins the match. The API takes round counts in `winnerScore` and `loserScore`, match-wide combat totals in `playerStats` and total elapsed seconds in `durationSec`. The game resolves round ties. A match draw has equal round scores and null winner and loser IDs.

### Bo3 rating model v2

[FACEIT CS2](https://support.faceit.com/hc/en-us/articles/10525200579740-FACEIT-CS2-Elo-and-skill-levels) ties Elo changes to expected win probability. [VALORANT 6.0](https://playvalorant.com/en-us/news/game-updates/valorant-patch-notes-6-0/) reduced round differential's influence relative to results. [Gunfight](https://www.callofduty.com/blog/2023/11/call-of-duty-modern-warfare-III-warzone-season-1-announcement) illustrates why short timed rounds can resolve without an elimination. ZeroSum therefore rates one match, prioritizes rounds and gives kill evidence a limited budget. [CS2 cooldowns](https://help.steampowered.com/en/faqs/view/7580-7BDB-1C9A-AC67) and [Siege's historical MMR rules](https://www.ubisoft.com/en-gb/game/rainbow-six/siege/news-updates/4hShcX2HZTG2ttIi3IIN9Y/matchmaking-rating) illustrate separate abandonment consequences. The tiers, weights and point burn below are ZeroSum design choices. Validate them over time against upset frequency, rating drift, disconnect rates and top-tier churn.

**Expectation and volatility.** Let A and B follow the stored player slots. Use the locked pre-match ratings. For A, `E = 1 / (1 + 10^((B − A)/400))` and `S = 1, 0.5, 0` for victory, draw and defeat. The conventional 400-point scale gives 10:1 odds at a 400-point advantage. Draws change neither win nor loss counters.

Use one-based global rank divided by population. Below 100 players everyone uses K=32, since a 1% tier would contain less than one player. Otherwise the top 1% uses 16, the remainder of the top 10% uses 24 and everyone else uses 32. These nested deciles damp the previous base sensitivity by half and a quarter. Percentile is a stability policy, not a measurement of skill uncertainty. Use `K = 2 K_A K_B / (K_A + K_B)`. This symmetric harmonic mean favors the less volatile side in a mixed match while allowing both tiers to contribute.

Valkey pipelines two ZREVRANKs, ZCARD and two score checks in one MULTI/EXEC before taking player locks. This costs O(log N) and needs no application lock. A missing member, command failure or disagreement with either locked score triggers one SQL snapshot for both ranks and the total. The tuple predicate `(elo_rating, id) > (rating, uuid)` supports range counts on `players_elo_rank_idx` and agrees with descending UUID ties. SQL exact counts may scan O(N) entries. They take no additional player row locks or exclusive table lock. A partially populated cache containing both players can still misstate population until rebuilt.

**Margin.** Set `L = max(0, winnerKills − loserKills)`. For ranked wins use

```text
anchor = 1 for 2–0, 24/32 for 2–1
M = anchor + 0.25 × (tanh(L / 10) − 0.5)
```

The anchors retain the prior 32 and 24 relative weights. Ten kills equal two full round targets. Scaling by this fixed budget keeps a 1–0 timer result modest. The centered kill adjustment spans at most the 0.25 gap between outcomes. Sweeps range from 0.875 to 1.125 and deciders from 0.625 to 0.875 before rounding. Extra kills give diminishing returns. A kill deficit never reverses a round win. At equal base ratings the host's reported kills can move the award by at most four points within a result. Headshots and deaths do not enter the formula. Draws, forfeits and custom wins use M=1, so unfinished games earn no combat bonus.

**Conservation and abandonment.** Round `K × M × (S − E)` once to the nearest integer, with half ties away from zero. Clamp that signed amount to `[100 − A, B − 100]` to get T. The payer can fund the entire transfer. Store deltas T and −T, so the integer sum is exactly zero for every normal result, even across tiers and at the floor. Add each stored delta to its own starting rating.

On a forfeit, transfer the ordinary M=1 amount first. Burn `min(8, leaverAfterTransfer − 100)` from the leaver alone. Eight equals half an even base loss and exceeds the largest possible four-point sweep premium over neutral before rounding. This removes the incentive to escape a blowout by leaving. The winner receives no part of the burn. Total change equals minus the actual burn. The floor can reduce it to zero, and a payer already at 100 funds no transfer. The sink limits inflation but cannot prevent coordinated win trading or distinguish a disconnect from intentional abandonment.

Both ingestion paths reserve `metadata.eloBreakdown` for the model version, position source, population, ranks, individual and effective K, expectation, margin, rounded request, funded transfer and actual burn. Match and stats rows supply scores, kills and pre-match ratings for replay. Existing historical rows retain their original values. Synthetic seeds simulate calibration K without a live ladder.

| A vs B | Outcome for A | Kills A–B | Shared K | ΔA | ΔB | Burn |
| --- | --- | --- | ---: | ---: | ---: | ---: |
| 800 vs 1000 | 2–0 | 10–2 | 32 | +25 | −25 | 0 |
| 1000 vs 1000 | 2–0 | 10–2 | 32 | +17 | −17 | 0 |
| 1200 vs 1000 | 2–0 | 10–2 | 32 | +8 | −8 | 0 |
| 1000 vs 1000 | 2–0 | 10–8 | 32 | +15 | −15 | 0 |
| 1000 vs 1000 | 2–1 | 15–7 | 32 | +13 | −13 | 0 |
| 1000 vs 1000 | 2–1 | 14–13 | 32 | +10 | −10 | 0 |
| 800 vs 1000 | Draw | — | 32 | +8 | −8 | 0 |
| 1100 vs 900 | 2–0, ranks 1 and 100 of 100 | 10–3 | 64/3 | +5 | −5 | 0 |
| 1000 vs 1000 | B forfeits | — | 32 | +16 | −24 | 8 |
| 100 vs 103 | 2–0 | 10–2 | 32 | +3 | −3 | 0 |

## Queue and EOS

All four ranked endpoints require an access JWT. The API reads the joining player's name and rating from PostgreSQL. One Valkey Lua invocation handles active-match lookup, enqueue or heartbeat, opponent selection, both removals and publication of the ticket and two active pointers. Other requests cannot run between these operations. Queue cancellation removes only the caller's sorted-set and hash entries.

The queue uses `queue:ranked` for rating and `queue:ranked:meta` for timestamps and display data. The script measures time in Valkey, discards candidates silent for over 30 seconds, and selects the closest eligible opponent by Elo, breaking ties by queue age. The longer wait allows a gap of 100 initially, 250 at 10 seconds, 500 at 20 seconds and any gap at 30 seconds. Joins and polls scan the full queue atomically, so script time grows linearly with queue size. These scripts assume a single Redis keyspace on one shard.

The earlier player hosts. Only that player can publish a six-character uppercase alphanumeric EOS code. A ready session needs continued `GET /api/v1/ranked/status` polling during play. Each such heartbeat renews the 600-second lease for the ticket and both active pointers. Queue polling every two to three seconds also keeps the pre-match heartbeat fresh. Completing or disputing a match releases only pointers that still name its ticket.

## Who can submit a result

**Dedicated server or simulator.** Only this trusted service holds the HMAC key. It signs the exact bytes of the timestamp, a period and the raw JSON body. The scoped JSON buffer is limited to 16 KiB. The API rejects bearer credentials, checks a five-minute timestamp window and compares equal-length SHA-256 digests in constant time. Send a unique 1–128 character `Idempotency-Key` and reuse it for retries. Use TLS and keep requests private. The specified signature excludes that header, so anyone who captures a signed request could change its key during the acceptance window.

**EOS listen server.** Each JWT subject must be on the ticket, and both reported player IDs and the map must match it. The first report per player is immutable in a 300-second Redis hash. One atomic script compares result, winner ID and both scores. Agreement uses host combat statistics. Disagreement closes the ticket as disputed, logs both sanitized reports and skips the database write. A lone report returns 202. Only the host can retry after the 15-second grace window to claim an opponent-no-report forfeit. The decision is frozen on the ticket so retries can recover a failed database commit. No API process timer is required.

**Anti-cheat limits.** Server-side validation checks participants, score shape, map, time and combat bounds. It cannot verify actual hits, a missing network message or collusion. A dishonest host can misstate combat totals or exploit a silent peer. The API never places the dedicated signing secret on an EOS client. A trusted game server must validate gameplay for stronger guarantees.

## Persistence and read paths

Migration `0002_stage1` adds the disabled-by-default email flag and backfills global and map totals from relational history. Pause old match writers for migration and cutover so no legacy writes miss aggregation. Each settlement upserts `player_stats` in the same transaction. Empty map or weapon names denote totals. At most 20 rows per player cover the current pools. Only observed weapons accrue stats. Profiles read by player primary-key prefix. Standings use the scope and games index with a five-game floor, or five decisions for win-rate sorting. The unfiltered ELO ladder includes everyone. Filtered ELO uses global ratings. K/D and win rate use scoped counters without reading match JSON.

Both routes use the same transaction. Check the key, lock both players in ascending UUID order, compute ELO, insert a match and two stats rows using one timestamp, then update both players. The unique key resolves concurrent retries. After a conflicting transaction rolls back, the API reads the winning row. For listen servers the ticket ID is the idempotency key. Participant retries can still find the committed record after the ticket expires.

After commit, one pipelined `ZADD` updates both scores. Cache failure emits a warning and leaves the durable result intact. A populated cache can temporarily contain stale scores after a failed write. Empty or unavailable leaderboard reads fall back to PostgreSQL and trigger a rebuild. The public page reads `ZREVRANGE` and `ZCARD` together in one pipelined transaction. PostgreSQL fallback reads the count and rows from one repeatable-read snapshot. Registration rebuilds the ladder if its new member is the only entry after eviction. The page and individual rank queries use descending rating then descending UUID, matching reverse sorted-set order on ties. The history query uses the player ID and a descending timestamp/UUID cursor with microsecond precision.

## Local measurements

These historical Pass 2 measurements predate the v2 rating lookup.

Measured on Windows with Node 24.22.1, pnpm 10.34.10, k6 2.4.0 and Docker Desktop running PostgreSQL 16 Alpine and Valkey 8 Alpine. The seed loaded 50,000 players, 250,000 matches, 500,000 stats rows and 50,000 leaderboard members. Ingestion ran last because it changes the data.

### Player history

The script compiled the production history query for the first seeded player, requested 20 rows plus one for pagination, and received 10 rows in both plans. It ran `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)` with the index first, dropped the index in a transaction, ran the same query again, rolled back and verified restoration. These are individual executions with shared buffer counts at the root plan node.

| player_match_stats_history_idx | Execution (ms) | Shared hits | Shared reads |
| --- | ---: | ---: | ---: |
| Present and used | 0.291 | 46 | 5 |
| Absent | 24.831 | 5,492 | 326 |

### HTTP workloads

One Fastify process served three consecutive 30-second closed-loop k6 runs on loopback. Both leaderboard requests used `limit=50&offset=0` with the same response fields. The baseline uses uncached SQL `ROW_NUMBER()` with descending rating and ID. The regular endpoint uses `ZREVRANGE` plus a batched PostgreSQL lookup. The indexed SQL fallback was not benchmarked separately. The ingestion workload signs a distinct 2–1 match on each iteration. The runner checks both pages before load, limits API logs to warnings and removes per-IP limits only on the three benchmarked routes in isolated benchmark mode.

| Workload | VUs | Requests | HTTP p95 (ms) | Requests/s | Failed requests | Checks passed |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| PostgreSQL ROW_NUMBER | 100 | 6,412 | 518.408785 | 210.51603639723774 | 0 | 100% |
| Valkey + PostgreSQL | 100 | 23,922 | 159.08010000000002 | 795.9496894581757 | 0 | 100% |
| HMAC match ingestion | 20 | 10,073 | 82.12179999999995 | 335.2971891307323 | 0 | 100% |

These local measurements include HTTP handling, serialization and datastore round trips. They describe one run on this machine. They do not predict hosted capacity.

### Reproduce in PowerShell

Use a working local `.env` with independent secrets. Start Compose and create the dedicated database once. Run the remaining commands in a fresh PowerShell session in the repository root. Only the benchmark seed replaces the five application tables in `zerosum_benchmark`. It also replaces the leaderboard in Valkey DB 14. Keep concurrent writers off these stores during the comparison.

```powershell
docker compose up -d --wait postgres valkey
docker compose exec -T postgres createdb -U zerosum zerosum_benchmark
$env:DATABASE_URL = "postgresql://zerosum:zerosum@127.0.0.1:5432/zerosum_benchmark"
$env:DATABASE_DIRECT_URL = ""
$env:REDIS_URL = "redis://127.0.0.1:6379/14"
pnpm db:migrate
$env:ALLOW_BENCHMARK_SEED = "true"
pnpm seed:benchmark
pnpm benchmark:explain
$env:ENABLE_BENCHMARK_ROUTES = "true"
pnpm benchmark:run
```

The runner binds to `127.0.0.1:39017`, passes the HMAC secret through the child environment and closes Fastify afterward. The seed streams tab-separated rows through PostgreSQL COPY FROM STDIN and publishes a pipelined staging ZSET after verifying its size. The default dev seed, `pnpm seed:dev`, expects an empty local `zerosum` database and DB 0. It adds 50 players and 200 matches. Vitest uses only `zerosum_test` and DB 15 for its fixtures.
