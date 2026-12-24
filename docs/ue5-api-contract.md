# ZeroSum UE5.5 HTTP contract · v1

Use the API origin directly over HTTPS. Send JSON bodies with `Content-Type: application/json`. The body limit is 16 KiB. All paths below use `/api/v1` except health. IDs are UUID strings. UTC timestamps use ISO 8601. The optional `X-Request-Id` accepts 1–128 letters, digits, underscores, periods or hyphens.

On boot, issue a non-blocking `GET /health/live` with a 45-second timeout. It returns 200 with `status: "ok"`. Readiness uses `GET /health/ready` with 200 or 503 and fields `status`, `db`, `redis`. Fetch `GET /config/ranked` for `mapPool`, `rules`, `weapons` and `configVersion`. Cache for up to 300 seconds.

## Session

Send `X-Client-Type: ue5` on **all four** auth POSTs. Register with `/auth/register` (201, username of 3–32 ASCII letters, digits or underscores, email and password of 8–1024 characters). Log in with `/auth/login` (200, identifier and password). The identifier is a username or email.

Both return `{accessToken,refreshToken,player:{id,username,email,eloRating}}`. Send `Authorization: Bearer <accessToken>` on authenticated calls. Default lifetimes are 900 seconds and seven days. Serialize `/auth/refresh` with body `{refreshToken}` and replace both tokens from its 200 response. Replaying a revoked refresh token revokes its entire family. Sign out via `/auth/logout` with the same body shape (204). Never ship the dedicated signing secret.

## Ranked queue and EOS

Authenticate every call. POST `/ranked/queue` without a body and poll GET `/ranked/status` every 2–3 seconds, continuing while playing to renew the ready ticket. Both return 200 with one of the following shapes.

- `{status,waitSec}` for `idle` or `queued`.
- `{status,matchId,opponent:{id,username,eloRating},mapName,rules}` for `matched_host` or `matched_client`.
- The same ticket fields plus `eosJoinCode` for `ready`.

The assigned host creates the lobby and POSTs `{matchId,eosJoinCode}` to `/ranked/session`. The code is six uppercase ASCII letters or digits. Success returns 200 with `{status:"ready",matchId,eosJoinCode}`. DELETE `/ranked/queue` cancels queueing (204).

## Both players report

POST `/matches/:matchId/report` with the ticket ID, bearer token and exactly these fields.

| Fields | Constraints |
| --- | --- |
| `result`, `winnerId`, `loserId` | `win`, `forfeit` or `draw`. Supply both distinct participants, or two nulls for a draw. |
| `winnerScore`, `loserScore` | Nonnegative round counts up to 2 and 1 respectively. A win requires 2 rounds. A draw requires equal counts. |
| `mapName`, `durationSec`, `aborted` | Ticket map, integer seconds 5–3600 (minimum 1 for forfeits), boolean. |
| `playerStats` | Exactly two distinct ticket participants, each with `playerId`, `kills`, `deaths`, `headshots`. Nonnegative integer totals, kills ≤ 100, headshots ≤ kills. |

A 202 response carries `{status:"awaiting_peer",graceWindowMs}`. Retry the unchanged report. Only the host can finalize a missing-peer forfeit after the grace window. The first report per participant is immutable. A 409 with `{status:"disputed"}` ends the match without a rating change. A 201 or replayed 200 returns the stored match with `id`, `idempotencyKey` (ticket ID), `playerAId`, `playerBId`, `winnerId`, `mode`, `result`, both scores, map name, duration, metadata and `playedAt`. Fetch the profile again for updated ratings.

## Reads and failures

- GET `/leaderboard?limit=50&offset=0` returns `{items,totalPlayers}`. `totalPlayers` is the integer population before pagination, including on empty pages. Request another page while `offset + limit < totalPlayers`. Each item has one-based rank, id, username, eloRating, wins and losses. A bearer token adds `currentPlayer`.
- GET `/players/:id` adds createdAt and winRate (fraction) to the standing. Authenticated GET `/players/me` also includes email.
- GET `/players/:id/matches?limit=20` returns `{items,nextCursor}`. Append the opaque cursor as `cursor` until null. Items include matchId, playedAt, both participant IDs, winnerId, result, mode, winnerScore, loserScore, mapName, durationSec, kills, deaths, headshots, eloBefore, eloAfter and eloDelta. Both list limits accept 1–100.
- History items with valid v2 data also include a top-level `eloBreakdown` object. It contains only `model` ("bo3-v2"), `kEffective` (shared K), `movMultiplier` (margin multiplier), `expectedScore` (0–1 for the requested player), `forfeitPenaltyBurned` (integer points removed from the leaver, 0–8 for the match) and `lookupSource` ("valkey" or "postgres"). All three calculation fields are numbers. Missing or malformed breakdowns are omitted. Raw metadata is private.
- Errors normally use `{error:{code,message,requestId,details?}}`. Validation details contain path and code. Correct 400 inputs, renew an expired access token once on 401, reauthenticate on invalid refresh, stop on 403, handle expired tickets on 404 and back off on 429 or 5xx.
