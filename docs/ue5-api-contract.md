# ZeroSum UE5.5 HTTP contract

Use `https://zerosum-api-7eyn.onrender.com` directly over HTTPS. Send JSON bodies with `Content-Type: application/json`. Omit Content-Type on bodyless requests. The body limit is 16 KiB. Use the `/api/v1` prefix for all routes except health and `/.well-known/*`. Player and match IDs are UUID strings. UTC timestamps use ISO 8601. The optional `X-Request-Id` accepts 1 to 128 letters, digits, underscores, periods or hyphens.

## Client version

Send `X-Client-Version: 0.1.3` on every game request. Use three decimal integers without a prefix, suffix or leading zeros. The API compares each component numerically against `MIN_CLIENT_VERSION` (defaults to `0.1.3` and cannot be set lower), so `0.1.10` follows `0.1.9`.

The check covers auth requests with `X-Client-Type: ue5`, every `/ranked` route and `POST /matches/:matchId/report`. It applies even when the client already has an access token. Browser auth and HMAC-signed `POST /matches` skip the check.

A missing, malformed or older version returns HTTP 426. Stop ranked polling and report retries, clear the local assignment and show `UPDATE TO PLAY` in the game. Keep a valid single-line `error.message` in the API subsystem. Use `Update ZeroSum to continue playing.` if the message is missing or invalid.

```json
{
  "error": {
    "code": "CLIENT_UPDATE_REQUIRED",
    "message": "Update ZeroSum to version 0.1.3 or later to play.",
    "minClientVersion": "0.1.3",
    "downloadUrl": "https://zerosum-platform.pages.dev/",
    "requestId": "example"
  }
}
```

## Startup checks

- On boot, issue a non-blocking `GET /health/live` with a 45-second timeout. It returns 200 with `status: "ok"`.
- `GET /health/ready` returns 200 or 503 with the fields `status`, `db` and `redis`.
- Fetch `GET /config/ranked` for `mapPool`, `rules`, `weapons` and `configVersion`. Cache the response for up to 300 seconds.

## Session

Send `X-Client-Type: ue5` on **every auth POST**, including login verification. To register, send a username of 3 to 32 ASCII letters, digits or underscores, an email and a password of 8 to 1024 characters to `/auth/register`. Success returns 201.

POST `/auth/login` with `{identifier,password}`. The identifier is a case-sensitive username or case-insensitive email. Branch on HTTP status before parsing a session.

- **200** completes login. Registration, completed login and refresh return `{accessToken,refreshToken,player:{id,username,email,eloRating}}`.
- **202** requires email verification and returns only `{"status":"email_code_required","challengeId":"<uuid>"}`. Prompt for the emailed code and POST `/auth/login/verify` with `{challengeId,code}` for a 200 session. Repeat password login to get a new challenge. Keep each code paired with its own challenge ID.

### UE sessions

Only one game session per account can use the API. A completed game login replaces the previous game session. The older client signs out on its next authenticated request after refresh fails. Browser sessions stay separate. Sign in again after upgrading from a build with an unmarked refresh token. A pending email challenge does not replace the active session.

Send `Authorization: Bearer <accessToken>` on authenticated calls. By default the access token lasts 900 seconds and the refresh token lasts seven days. Serialize `/auth/refresh` with body `{refreshToken}` and replace both tokens from its 200 response. Replaying a revoked refresh token revokes its entire family. Sign out via `/auth/logout` with the same body shape (204). Never ship the dedicated signing secret.

### Browser sessions

Omit the UE header in the browser. Completed sessions set the HttpOnly `zs_refresh_token` cookie and omit refreshToken from JSON. Browser refresh and logout use the cookie with no body. A 202 issues neither tokens nor cookies.

### Password recovery and optional email 2FA

Send each code as a string of six ASCII digits. Preserve leading zeros. Each expires after 600 seconds, five incorrect guesses or one successful use. A fresh reset or settings code replaces the previous code for that purpose. All POST bodies are strict JSON objects.

| POST | Body | Authentication and response |
| --- | --- | --- |
| `/auth/password/reset/request` | `{email}` | Public. 202 `{"status":"accepted"}` for any valid email, including unknown addresses and suppressed deliveries. |
| `/auth/password/reset/confirm` | `{email,code,newPassword}` | Public. Same password rules as registration. 204 revokes all refresh families. Clear local tokens and sign in again. Browser access JWTs expire normally. Game access ends on revocation. |
| `/auth/2fa/request` | `{enabled,password}` | Bearer plus current password. Boolean true enables, false disables. 202 `{"status":"email_code_required"}`, 409 if already in that state. |
| `/auth/2fa/confirm` | `{enabled,code}` | Same account Bearer and same boolean. 204 applies the setting. Read `email2faEnabled` from `/players/me`. |

401 `INVALID_CODE` means the code is wrong or the challenge has expired, was consumed or was invalidated. 401 `INVALID_CREDENTIALS` requires password entry. These errors are separate from an expired access JWT.

Per-IP limits are 5/minute per settings or reset request route, 15/minute per verification route and 10/minute on login in production. Delivery is limited to three per address per purpose in 15 minutes and 300 attempts per 24-hour budget window across the service. Respect 429. A 503 `MAIL_UNAVAILABLE` on login or settings means retry later.

## EOS Connect identity

1. Signed-in players POST `/auth/oidc/token` with Bearer and no body (10/minute/IP). For **Play as Guest**, POST `/auth/oidc/guest` without credentials or body (5/minute/IP). Both return 200 `{"idToken":"<compact JWT>","expiresIn":300}`. Keep it in memory and never log it. Neither endpoint sets cookies or returns a ZeroSum session.
2. Call `EOS_Connect_Login` with `EOS_Connect_Credentials.Type = EOS_ECT_OPENID_ACCESS_TOKEN` and `Token` set to the raw UTF-8 idToken without a Bearer prefix. EOS verifies the ID token against the JWKS. Skip Epic Account Services and `EOS_Auth_Login`. On `EOS_InvalidUser` for a new identity pass the returned continuance token to `EOS_Connect_CreateUser`. Use the resulting Product User ID for EOS P2P and lobbies.
3. When EOS reports that authentication has expired, obtain a fresh account ID token and repeat Connect login.

The API creates a new identity each time it issues a guest token. Guest play ends with the EOS session. Re-enter as a new guest and rejoin by code. EOS may create a PUID for a guest. ZeroSum stores no guest account, session, rank or stats. Guest clients must skip the ranked queue and both report paths. Neither kind of EOS token is a ZeroSum access token.

### Epic Developer Portal setup

Under Product Settings → Identity Providers add OpenID with JWKS verification, then enable it under Sandboxes → Identity Providers for each applicable sandbox. See [Epic provider setup](https://dev.epicgames.com/docs/epic-online-services/eos-fundamentals/identity-provider-management) and [external credentials](https://dev.epicgames.com/docs/api-ref/enums/eos-e-external-credential-type).

| Field | Value |
| --- | --- |
| Provider label | `ZeroSum` |
| Issuer (iss) | `https://zerosum-api-7eyn.onrender.com` |
| Public JWKS URL | `https://zerosum-api-7eyn.onrender.com/.well-known/jwks.json` |
| Expected audience (aud) | `zerosum-eos` |
| Account ID claim | `sub` (account UUID or `guest-<uuid>`) |
| Display name claim | `name` (username or `Guest-<8 hex digits>`) |

Public metadata at `GET /.well-known/openid-configuration` advertises the issuer and key URL. ID tokens use RS256 with a public-key thumbprint as `kid`, a boolean `guest`, unique `jti` and Unix seconds `iat` and `exp`. This integration uses direct issuance and JWKS only. No UserInfo URL, browser redirects, client secret or private key goes into Epic.

## Ranked queue and EOS

Each round ends at five kills or 3:00 (`rules.timeLimitSec = 180`). More kills wins the round. A tied timeout consumes a round without awarding a point. Two wins end the match early. After three rounds the leader wins, including 1-0, and equal scores are a draw.

Use the **game accessToken** on every ranked call. Generate a fresh hyphenated GUID for each search. POST `{attemptId}` to `/ranked/queue` and poll `GET /ranked/status` every 2 to 3 seconds. Retry a failed POST with the same attempt ID. Queue entries go stale after 15 seconds of silence. The game cancels a search after five minutes. Unpublished assignments expire after 120 seconds. During setup poll every 2.5 seconds. During play poll every 60 seconds to renew the 600-second ready lease. The ready ticket and both assignments expire together at most 11 minutes after first publication, even if the code changes. After expiry status returns `idle`. Requeue with a fresh GUID. The first accepted report starts a fixed 300-second settlement lease for both assignments and the report hash. Polling cannot extend it. The queue and status endpoints both return 200. The fields depend on the queue state.

- `{status,waitSec}` for `idle` or `queued`.
- `{status,role,matchId,opponent:{id,username,eloRating},mapName,rules}` for `matched_host` or `matched_client`.
- The same ticket fields plus `eosJoinCode` for `ready`. On both matched and ready tickets, `role` identifies the caller as `host` or `client`.

The assigned host creates the lobby and POSTs `{matchId,eosJoinCode}` to `/ranked/session`. The code is six uppercase ASCII letters or digits. Success returns 200 with `{status:"ready",matchId,eosJoinCode}`. Both active assignments must still match the ticket. Wait for the ready state before joining or reporting. The host can repeat the same publication, but cannot change the code once reporting begins.

Send the same `{attemptId}` on `DELETE /ranked/queue`. The API returns 200 with `idle` or the existing assignment in one atomic operation. It neither pairs players nor renews the lease. Valkey blocks delayed joins for that attempt for 120 seconds. A different queued attempt or an unavailable assignment returns 409. Retry transport failures before confirming cancellation.

POST and DELETE also accept an empty body or `{}` with the version header. DELETE without an attempt ID returns 204 on success and leaves an existing pairing intact.

## Match reports

Both players POST `/matches/:matchId/report` with the ticket ID, bearer token and exactly these fields.

| Fields | Constraints |
| --- | --- |
| `result`, `winnerId`, `loserId` | `win`, `forfeit` or `draw`. Supply both distinct participants, or two nulls for a draw. |
| `winnerScore`, `loserScore` | Nonnegative round counts up to 2 and 1 respectively. Wins are 2-0, 2-1 or 1-0. A 1-0 requires at least 360 seconds for two tied timeouts. A draw requires equal counts. |
| `mapName`, `durationSec`, `aborted` | Ticket map, integer seconds 5 to 3600 (minimum 1 for forfeits), boolean. |
| `playerStats` | Exactly two distinct ticket participants, each with `playerId`, `kills`, `deaths`, `headshots`, optional `weaponStats`. Nonnegative signed 32-bit integer totals, kills ≤ 100, headshots ≤ kills. |

### Example player entry for either POST path

```json
{
  "playerId": "00000000-0000-4000-8000-000000000001",
  "kills": 10, "deaths": 3, "headshots": 4,
  "weaponStats": [
    { "weapon": "MP7", "kills": 1, "deaths": 3, "headshots": 1 },
    { "weapon": "M4A1", "kills": 9, "deaths": 0, "headshots": 3 }
  ]
}
```

Omit `weaponStats` independently per player when data is unavailable or there were no kills or deaths. Otherwise supply 1 to 4 unique rows using only `MP7`, `MP5`, `M4A1`, `AK103`. Use the player's equipped weapon at death. Every row requires all three combat counts, the same bounds as totals and at least one kill or death. Each column must sum exactly to the player's total. Each represented weapon gets the match outcome once. Missing breakdowns contribute only to global and map totals.

Peer consensus compares result, winner and scores. The host supplies both players' authoritative combat rows.

### Trusted server submission

Only trusted servers may POST `/matches` with this same schema, optional `mode` (`ranked` by default, or `custom`), optional object `metadata` and optional `aborted` (default false). Use the existing [HMAC and idempotency protocol](../ARCHITECTURE.md#who-can-submit-a-result). Never call this endpoint from UE clients.

### Peer report responses

- HTTP 202 carries `{status:"awaiting_peer",graceWindowMs}`. Retry the unchanged report. If only the client has reported, its retry after grace closes the ticket as disputed (409) without rating changes. A host retry after grace can settle a missing client. The grace window is at most 15 seconds. A host-reported client win stands in that case, including a host forfeit. A host-only draw returns 409 disputed with no rating or stat changes. A host-only win records a forfeit against the absent client. The API keeps each participant's first report unchanged.
- HTTP 409 with `{status:"disputed"}` ends the match without a rating change.
- HTTP 201 or a replayed 200 returns the stored match with `id`, `idempotencyKey` (ticket ID), `playerAId`, `playerBId`, `winnerId`, `mode`, `result`, both scores, map name, duration, metadata and `playedAt`. Fetch the profile again for updated ratings.

## Reads and failures

### Leaderboard filters and ordering

GET `/leaderboard?limit=50&offset=0&sort=elo` accepts `sort=elo|kd|winRate`, optional `map=L_Eden|L_Monolith|L_Nexus` and optional `weapon=MP7|MP5|M4A1|AK103`. Sort, map and weapon values are case-sensitive. Optional `search` matches a literal username substring (1-32 characters, case-insensitive) across pages. Search narrows `totalPlayers` and `items` while preserving ranks and `currentPlayer` in the selected scope. Combined filters use the intersection.

Each item includes one-based rank, id, username, ranked rating points (`eloRating`), wins, losses, kills, headshots, kd and winRate. Sort descending by metric then descending UUID. K/D is kills divided by max(1, deaths). Win rate is wins divided by the sum of wins and losses. It is zero without decisions.

The unfiltered rating leaderboard includes accounts with a win or loss. Other queries include `games` and require five games in the selected scope. Win rate sorting requires five decisions. Draws count as games only. With filters, rating order uses each qualifying player's global rating, with combat and outcomes specific to the filter.

`totalPlayers` counts eligible accounts before pagination even on empty pages. Request another page while `offset + limit < totalPlayers`. A bearer adds `currentPlayer`, the signed-in player's item or null when unqualified.

### Player profiles

GET `/players/:id` adds createdAt and three arrays to the global standing. `byMap` rows include mapName, `byWeapon` rows include weapon and `byMapWeapon` rows include both. Each row also contains games, wins, losses, kills, deaths, headshots, kd and winRate. Only observed combinations appear, without a sample floor. Authenticated GET `/players/me` also includes email and email2faEnabled.

### Match history

GET `/players/:id/matches?limit=20` returns `{items,nextCursor}`. Optional `map` uses the same map names as the leaderboard. Keep the map fixed. Use the next cursor value as the opaque `cursor` parameter. Stop when the next cursor is null. A malformed cursor returns 400 `INVALID_CURSOR`.

Items include matchId, playedAt, both participant IDs, `opponent: {id, username}`, winnerId, result, mode, winnerScore, loserScore, mapName, durationSec, kills, deaths, headshots and ranked rating points before and after the match (`eloBefore` and `eloAfter`). `eloDelta` is the signed change. Both list limits accept 1 to 100.

The optional top-level `eloBreakdown` object explains the rating calculation. It contains only `model` (`"bo3-v2"`), `kEffective` (shared K), `movMultiplier` (margin multiplier), `expectedScore` (0 to 1 for the requested player), `forfeitPenaltyBurned` (0 to 8 ranked rating points deducted from the leaver) and `lookupSource` ("valkey" or "postgres"). All three calculation fields are numbers. Missing or malformed breakdowns are omitted. Raw metadata is private.

### Errors

Most errors return `{error:{code,message,requestId,details?}}`. Validation details contain path and code.

- Correct invalid inputs on 400 (`VALIDATION` or `BAD_REQUEST`). Reports require both current assignments. A 413 or 415 (`BAD_REQUEST`) means check the body size or media type.
- A 409 `CONFLICT` on queue or publication ends the attempt. A report dispute uses the separate `status` response above.
- Renew an expired access token once on 401 `UNAUTHORIZED`. Sign in again if refresh returns 401 `INVALID_REFRESH`.
- Stop on 403 `FORBIDDEN` and handle expired tickets on 404 `NOT_FOUND`.
- Back off on 429 `RATE_LIMIT` or 5xx, including 500 `INTERNAL`. A 426 `CLIENT_UPDATE_REQUIRED` stops ranked work.
