import { reset } from "./setup.js";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { eq } from "drizzle-orm";
import { afterAll, beforeEach, expect, test } from "vitest";
import { buildApp } from "../src/app.js";
import { db, pool } from "../src/db/client.js";
import { matches, players, playerMatchStats, playerStats } from "../src/db/schema.js";
import { env, clientVersion, meetsMinimum, parseEnv } from "../src/env.js";
import { leaderboardKey, rebuildLeaderboardFromDb, redis } from "../src/lib/redis.js";
import { issue } from "../src/modules/auth/tokens.js";
import { mapPool, rules } from "../src/modules/config/ranked.js";

const app = buildApp();
beforeEach(reset);
afterAll(async () => {
  try { await reset(); } finally { await app.close(); }
});

async function player(eloRating = 1000) {
  const username = randomUUID().slice(0, 12);
  const [p] = await db.insert(players).values({
    username, email: username + "@example.invalid", passwordHash: "unused", eloRating,
  }).returning();
  if (!p) throw new Error("Missing fixture");
  const { accessToken } = await issue(db, p, true);
  return { id: p.id, headers: { "x-client-version": "0.1.3", authorization: "Bearer " + accessToken } };
}
type Player = Awaited<ReturnType<typeof player>>;
const summary = (a: Player, b: Player, mapName = "L_Eden") => ({
  result: "win", winnerId: a.id, loserId: b.id, winnerScore: 2, loserScore: 0,
  mapName, durationSec: 240, aborted: false,
  playerStats: [
    { playerId: a.id, kills: 10, deaths: 3, headshots: 4 },
    { playerId: b.id, kills: 3, deaths: 10, headshots: 1 },
  ],
});
function signed(body: string, secret = env.HMAC_SECRET, timestamp = String(Math.floor(Date.now()/1000))) {
  return {
    "content-type": "application/json", "idempotency-key": randomUUID(),
    "x-zerosum-timestamp": timestamp,
    "x-zerosum-signature": createHmac("sha256", secret).update(timestamp + "." + body).digest("hex"),
  };
}
const dedicated = (payload: string, headers: Record<string, string | undefined> = signed(payload)) =>
  app.inject({ method: "POST", url: "/api/v1/matches", payload,
    headers: Object.fromEntries(Object.entries(headers).filter(([, value]) => value !== undefined)),
  });
const record = async (p: Player) => (await db.select().from(players).where(eq(players.id, p.id)))[0]!;
const ranked = (p: Player, path: string, method: "POST" | "GET" | "DELETE", payload?: object) =>
  app.inject({ method, url: "/api/v1/ranked/" + path, headers: p.headers, payload });
const join = (p: Player) => ranked(p, "queue", "POST");
const poll = (p: Player) => ranked(p, "status", "GET");
type State = { matchId: string; status: string; mapName: string; opponent: { id: string } };
async function pair(publish = true) {
  const host = await player();
  const client = await player();
  expect((await join(host)).json()).toEqual({ status: "queued", waitSec: 0 });
  const { matchId, mapName } = (await join(client)).json<State>();
  if (publish) {
    expect((await ranked(host, "session", "POST", { matchId, eosJoinCode: "ABC123" })).statusCode).toBe(200);
  }
  const body = summary(host, client, mapName);
  const report = (p: Player, payload: object = body) => app.inject({
    method: "POST", url: "/api/v1/matches/" + matchId + "/report", headers: p.headers, payload,
  });
  return { host, client, matchId, body, report };
}

test("public config hash and disabled benchmark route", async () => {
  const res = await app.inject("/api/v1/config/ranked");
  const { configVersion, ...config } = res.json<Record<string, unknown>>();
  expect(res.headers["cache-control"]).toContain("public");
  expect(configVersion).toBe(createHash("sha256").update(JSON.stringify(config)).digest("hex"));
  expect(config).toMatchObject({ rules: { rating: rules.rating } });
  expect(config).toMatchObject({ mapPool, rules: { roundsToWin: 2, maxRounds: 3, timeLimitSec: 180, killLimit: 5 },
    weapons: { MP7: { rpm: 950 }, MP5: { rpm: 800 }, M4A1: { rpm: 810 }, AK103: { rpm: 600 } } });
  expect((await app.inject("/api/v1/benchmark/leaderboard")).statusCode).toBe(404);
});

test("ten concurrent signed retries produce a single committed match and rating change", async () => {
  const a = await player(), b = await player();
  const body = JSON.stringify(summary(a, b), null, 2);
  const headers = signed(body);
  const results = await Promise.all(Array.from({ length: 10 }, () => dedicated(body, headers)));
  expect(results.map(r => r.statusCode).toSorted()).toEqual([...Array(9).fill(200), 201]);
  expect(new Set(results.map(r => r.body)).size).toBe(1);
  expect(await db.$count(matches)).toBe(1);
  expect(await db.$count(playerMatchStats)).toBe(2);
  expect(await record(a)).toMatchObject({ eloRating: 1016, wins: 1, losses: 0 });
  expect(await record(b)).toMatchObject({ eloRating: 984, wins: 0, losses: 1 });
  expect(await redis.zmscore(leaderboardKey, a.id, b.id)).toEqual(["1016", "984"]);
});

const deadlocks = async () => (await pool.query<{ deadlocks: string }>(
  "SELECT deadlocks FROM pg_stat_database WHERE datname=current_database()")).rows[0]!.deadlocks;

test("a 2-1 ranked win awards a smaller change than a sweep and invalid rounds cannot commit", async () => {
  const a = await player(), b = await player();
  const body = { ...summary(a,b), loserScore: 1 };
  for (const scores of [{ winnerScore: 1 }, { winnerScore: 3 }, { loserScore: 2 }]) {
    expect((await dedicated(JSON.stringify({ ...body, ...scores }))).statusCode).toBe(400);
  }
  expect((await dedicated(JSON.stringify(body))).statusCode).toBe(201);
  expect(await record(a)).toMatchObject({ eloRating: 1012, wins: 1 });
  expect(await record(b)).toMatchObject({ eloRating: 988, losses: 1 });
});

test("opposing matches lock in UUID order with no deadlocks", async () => {
  const before = await deadlocks();
  const a = await player(), b = await player();
  const responses = await Promise.all([summary(a,b), summary(b,a)].map(s => dedicated(JSON.stringify(s))));
  expect(responses.map(r => r.statusCode)).toEqual([201, 201]);
  expect(await deadlocks()).toBe(before);
  const rows = await db.select().from(players);
  expect(rows.map(p => p.eloRating).toSorted((x,y) => x-y)).toEqual([998, 1002]);
  for (const row of rows) expect(row).toMatchObject({ wins: 1, losses: 1 });
  expect(await db.$count(playerMatchStats)).toBe(4);
});

test("raw HMAC rejects player credentials, malformed signatures, tampering and clock skew", async () => {
  const a = await player();
  const body = JSON.stringify(summary(a, await player()));
  const headers = signed(body);
  for (const bad of [
    { ...headers, "x-zerosum-signature": undefined }, { ...headers, "x-zerosum-signature": "bad" },
    { ...headers, "x-zerosum-timestamp": undefined }, { ...headers, ...a.headers }, signed(body + " "),
    signed(body, "wrong"), signed(body, env.HMAC_SECRET, "abc"),
    ...[-301, 305].map(n => signed(body, env.HMAC_SECRET, String(Math.floor(Date.now()/1000) + n))),
  ]) expect((await dedicated(body, bad)).statusCode).toBe(401);
  for (const key of [undefined, "", "x".repeat(129)]) {
    expect((await dedicated(body, { ...headers, "idempotency-key": key })).statusCode).toBe(400);
  }
  expect(await db.$count(matches)).toBe(0);
});

test("both ingestion paths reject impossible combat, maps, participants and times", async () => {
  const { host, report, body } = await pair();
  const [a,b] = body.playerStats;
  for (const invalid of [
    { mapName: "Depot" }, { durationSec: 4 }, { durationSec: 3601 }, { durationSec: 0, result: "forfeit" },
    { playerStats: [a, { ...b, headshots: 4 }] }, { playerStats: [{ ...a, kills: 101 }, b] },
    { playerStats: [a, { ...b, deaths: -1 }] }, { playerStats: [a,a] }, { winnerId: randomUUID() },
  ]) {
    const payload = { ...body, ...invalid };
    expect((await dedicated(JSON.stringify(payload))).statusCode).toBe(400);
    expect((await report(host, payload)).statusCode).toBe(400);
  }
  expect(await db.$count(matches)).toBe(0);
});

test("draws adjust unequal ratings without wins and short forfeits honor the floor", async () => {
  const a = await player(1200), b = await player(1000);
  const draw = { ...summary(a,b), winnerId: null, loserId: null, result: "draw", winnerScore: 1, loserScore: 1 };
  expect((await dedicated(JSON.stringify(draw))).statusCode).toBe(201);
  expect(await record(a)).toMatchObject({ wins: 0, losses: 0, eloRating: 1192 });
  expect(await record(b)).toMatchObject({ wins: 0, losses: 0, eloRating: 1008 });
  const c = await player(100), d = await player(100);
  expect((await dedicated(JSON.stringify({ ...summary(c,d), result: "forfeit", durationSec: 1 }))).statusCode).toBe(201);
  expect(await record(d)).toMatchObject({ losses: 1, eloRating: 100 });
});

test("four racing joins yield two disjoint tickets, stable through retries and queue deletion", async () => {
  const group = await Promise.all(Array.from({ length: 4 }, () => player()));
  const joins = await Promise.all(group.map(join));
  expect(joins.map(r => r.statusCode)).toEqual([200,200,200,200]);
  const states = await Promise.all(group.map(async p => (await poll(p)).json<State>()));
  expect(new Set(states.map(s => s.matchId)).size).toBe(2);
  expect(new Set(states.map(s => s.opponent.id))).toEqual(new Set(group.map(p => p.id)));
  for (const [i, state] of states.entries()) {
    const peer = states[group.findIndex(p => p.id === state.opponent.id)]!;
    expect(peer.matchId).toBe(state.matchId);
    expect(peer.status).not.toBe(state.status);
    expect(peer.opponent.id).toBe(group[i]!.id);
    expect((await join(group[i]!)).json()).toEqual(state);
    expect((await ranked(group[i]!, "queue", "DELETE")).statusCode).toBe(204);
    expect((await poll(group[i]!)).json()).toEqual(state);
  }
  expect(await redis.zcard("queue:ranked")).toBe(0);
  expect(await redis.hlen("queue:ranked:meta")).toBe(0);
});

async function age(p: Player, ageMs: number, stale = false) {
  const key = "queue:ranked:meta";
  const info = JSON.parse((await redis.hget(key, p.id))!);
  info.joinedAtMs -= ageMs;
  if (stale) info.lastSeenMs -= ageMs;
  await redis.hset(key, p.id, JSON.stringify(info));
}

test.each([
  [0, 100, true], [0, 101, false],
  [10000, 250, true], [10000, 251, false],
  [20000, 500, true], [20000, 501, false],
  [30000, 1800, true],
] as const)("longer wait %i ms and rating gap %i yield match=%s", async (wait, gap, matched) => {
  const first = await player(), next = await player(1000 + gap);
  await join(first);
  await age(first, wait);
  expect((await join(next)).json()).toMatchObject(matched
    ? { status: "matched_client", opponent: { id: first.id } }
    : { status: "queued" });
});

test("closest eligible opponent beats the oldest, with queue age breaking ties", async () => {
  const far = await player(600), near = await player(920), tied = await player(1080);
  for (const p of [far, near, tied]) await join(p);
  await age(far, 30000);
  await age(near, 1000);
  expect((await join(await player())).json()).toMatchObject({ opponent: { id: near.id } });
});

test.each(["host", "client"])("125 point gap pairs distinct players on %s heartbeat", async trigger => {
  const host = await player(964), client = await player(1089);
  await join(host);
  expect((await join(client)).json()).toMatchObject({ status: "queued" });
  await age(host, 11000);
  const { matchId } = (await poll(trigger === "host" ? host : client)).json<State>();
  expect(JSON.parse((await redis.get("match:ticket:" + matchId))!)).toMatchObject({
    host_id: host.id, client_id: client.id,
    host: { id: host.id, eloRating: 964 }, client: { id: client.id, eloRating: 1089 },
  });
  expect((await join(host)).json()).toMatchObject({ matchId, role: "host", opponent: { id: client.id } });
  expect((await join(client)).json()).toMatchObject({ matchId, role: "client", opponent: { id: host.id } });
});

test("duplicate pre-game slots allow both players to requeue without deleting the new match", async () => {
  const { host, client, matchId } = await pair(false);
  const key = "match:ticket:" + matchId;
  const t = JSON.parse((await redis.get(key))!);
  await redis.set(key, JSON.stringify({ ...t, client_id: host.id, client: t.host }), "EX", 60);
  expect((await join(client)).json()).toMatchObject({ status: "queued" });
  const next = (await join(host)).json<State>();
  expect(next.matchId).not.toBe(matchId);
  expect(next.opponent.id).toBe(client.id);
  expect((await poll(client)).json()).toMatchObject({ matchId: next.matchId, opponent: { id: host.id } });
});

test("widening on heartbeat, earlier host, validated EOS handoff and host authorization", async () => {
  const host = await player(), client = await player(1220);
  await join(host);
  expect((await join(client)).json()).toMatchObject({ status: "queued" });
  await age(host, 11000);
  const state = (await poll(host)).json<State>();
  expect(state).toMatchObject({ status: "matched_host", opponent: { id: client.id }, rules });
  const session = { matchId: state.matchId, eosJoinCode: "AB1CD2" };
  expect((await ranked(client, "session", "POST", session)).statusCode).toBe(403);
  expect((await ranked(host, "session", "POST", { ...session, eosJoinCode: "abc12!" })).statusCode).toBe(400);
  expect((await ranked(host, "session", "POST", session)).statusCode).toBe(200);
  const keys = ["match:ticket:" + state.matchId, "player:active_match:" + host.id, "player:active_match:" + client.id];
  for (const key of keys) await redis.expire(key, 30);
  expect((await poll(client)).json()).toMatchObject({ ...session, status: "ready" });
  for (const key of keys) expect(await redis.ttl(key)).toBeGreaterThan(590);
});

test("stale candidates are evicted and queue cancellation clears both structures", async () => {
  expect((await app.inject({ url: "/api/v1/ranked/status", headers: { "x-client-version": "0.1.3" } })).statusCode).toBe(401);
  const a = await player(), b = await player();
  await join(a);
  await age(a, 15000, true);
  expect((await join(b)).json()).toMatchObject({ status: "queued" });
  expect((await poll(a)).json()).toMatchObject({ status: "idle" });
  await ranked(b, "queue", "DELETE");
  expect(await redis.zcard("queue:ranked")).toBe(0);
  expect(await redis.hlen("queue:ranked:meta")).toBe(0);
});

test("old 30s settings cannot extend the disconnect windows", () => {
  const config = parseEnv({ ...process.env, QUEUE_HEARTBEAT_TTL_MS: "30000", REPORT_FORFEIT_GRACE_MS: "30000" });
  expect(config.QUEUE_HEARTBEAT_TTL_MS).toBe(15000);
  expect(config.REPORT_FORFEIT_GRACE_MS).toBe(15000);
});

test("publication requires both assignments, renews the pair and precedes any report", async () => {
  const { host, client, matchId, report } = await pair(false);
  const publish = (eosJoinCode: string) => ranked(host, "session", "POST", { matchId, eosJoinCode });
  expect((await report(host)).statusCode).toBe(400);
  expect(await redis.exists("match:report:" + matchId)).toBe(0);
  const keys = ["match:ticket:" + matchId, "player:active_match:" + host.id, "player:active_match:" + client.id];
  for (const key of keys) await redis.expire(key, 10);
  await redis.set(keys[2]!, randomUUID(), "EX", 10);
  expect((await publish("ABC123")).statusCode).toBe(409);
  await redis.set(keys[2]!, matchId, "EX", 10);
  expect((await publish("ABC123")).statusCode).toBe(200);
  for (const key of keys) expect(await redis.ttl(key)).toBeGreaterThan(590);
  expect((await report(client)).statusCode).toBe(202);
  expect((await publish("ABC123")).statusCode).toBe(200);
  expect((await publish("DEF456")).statusCode).toBe(409);
  expect((await poll(host)).json()).toMatchObject({ eosJoinCode: "ABC123" });
});

test("only participants report, host stats win, and committed retries survive ticket expiry", async () => {
  const { host, client, matchId, body, report } = await pair();
  const outsider = await player();
  expect((await report(outsider)).statusCode).toBe(403);
  const first = await report(client, { ...body, playerStats: body.playerStats.map(p => ({ ...p, kills: 6 })) });
  expect(first.statusCode).toBe(202);
  expect(first.json()).toEqual({ status: "awaiting_peer", graceWindowMs: 100 });
  expect(await redis.ttl("match:report:" + matchId)).toBeGreaterThan(295);
  const outcomes = await Promise.all([report(host), report(host)]);
  expect(outcomes.map(r => r.statusCode).toSorted()).toEqual([200, 201]);
  expect((await db.select().from(playerMatchStats).where(eq(playerMatchStats.playerId, host.id)))[0])
    .toMatchObject({ kills: 10, eloDelta: 16 });
  expect((await db.select().from(matches))[0]?.metadata).toMatchObject({
    eloBreakdown: { effectiveK: 32, transferA: 16, burned: 0 },
  });
  expect((await record(host)).eloRating + (await record(client)).eloRating).toBe(2000);
  expect(JSON.parse((await redis.get("match:ticket:" + matchId))!).status).toBe("completed");
  expect((await poll(client)).json()).toMatchObject({ status: "idle" });
  await redis.del("match:ticket:" + matchId);
  expect((await report(host)).statusCode).toBe(200);
  expect((await report(outsider)).statusCode).toBe(403);
  expect(await db.$count(matches)).toBe(1);
});

test.each(["winner", "score"])("disputed %s is terminal with zero rating change", async field => {
  const { host, client, matchId, body, report } = await pair();
  await report(host);
  const change = field === "winner" ? { winnerId: client.id, loserId: host.id } : { loserScore: 1 };
  const result = await report(client, { ...body, ...change });
  expect(result.statusCode).toBe(409);
  expect(result.json()).toEqual({ status: "disputed" });
  expect((await report(host)).statusCode).toBe(409);
  expect(JSON.parse((await redis.get("match:ticket:" + matchId))!).status).toBe("disputed");
  expect(await db.$count(matches)).toBe(0);
  expect(await record(host)).toMatchObject({ eloRating: 1000, wins: 0 });
  expect(await record(client)).toMatchObject({ eloRating: 1000, losses: 0 });
});

test("losing the report hash cannot replace the first accepted result", async () => {
  const { host, client, matchId, body, report } = await pair();
  expect((await report(host)).statusCode).toBe(202);
  await redis.del("match:report:" + matchId);
  const replacement = summary(client, host, body.mapName);
  await report(host, replacement);
  expect((await report(client, replacement)).statusCode).toBe(409);
  expect(await db.$count(matches)).toBe(0);
});

test.each(["host", "client"] as const)("a stale ticket cannot settle after %s reassignment", async role => {
  const match = await pair();
  expect((await match.report(match.host)).statusCode).toBe(202);
  const key = "player:active_match:" + match[role].id;
  const next = randomUUID();
  await redis.set(key, next, "EX", 60);
  expect((await match.report(match.client)).statusCode).toBe(400);
  expect(await redis.get(key)).toBe(next);
  expect(await db.$count(matches)).toBe(0);
});

test.each(["expired", "paired"])("a retry of a previously %s attempt cannot displace a new search", async state => {
  const a = await player();
  const old = { attemptId: randomUUID() }, current = { attemptId: randomUUID() };
  const enroll = (body: object) => ranked(a, "queue", "POST", body);
  expect((await enroll(old)).json()).toMatchObject({ status: "queued" });
  if (state === "expired") {
    await age(a, 20000, true);
    expect((await poll(a)).json()).toMatchObject({ status: "idle" });
  } else {
    const b = await player();
    const { matchId } = (await join(b)).json<State>();
    expect((await enroll(old)).json()).toMatchObject({ matchId });
    await redis.del("match:ticket:" + matchId);
  }
  expect((await enroll(current)).json()).toMatchObject({ status: "queued" });
  expect((await enroll(old)).json()).toMatchObject({ status: "idle" });
  expect((await ranked(a, "queue", "DELETE", current)).json()).toMatchObject({ status: "idle" });
});

test("a retry that discovers its own expired heartbeat stays cancelled", async () => {
  const p = await player(), attempt = { attemptId: randomUUID() };
  const enroll = () => ranked(p, "queue", "POST", attempt);
  await enroll();
  await age(p, 20000, true);
  expect((await enroll()).json()).toMatchObject({ status: "idle" });
  expect((await poll(p)).json()).toMatchObject({ status: "idle" });
});

test("a surviving pointer cannot renew a split assignment", async () => {
  const { host, client, matchId } = await pair();
  await redis.del("player:active_match:" + client.id);
  const ticket = "match:ticket:" + matchId;
  await redis.expire(ticket, 30);
  expect((await poll(host)).statusCode).toBe(409);
  expect(await redis.ttl(ticket)).toBeLessThanOrEqual(30);
});

test("a real rollback freezes the peer decision for concurrent retries", async () => {
  const { host, client, matchId, report, body } = await pair();
  await db.insert(playerStats).values({
    playerId: client.id, mapName: body.mapName, weapon: "", games: 2147483647,
    wins: 0, losses: 0, kills: 0, deaths: 0, headshots: 0,
  });
  expect((await report(host)).statusCode).toBe(202);
  expect((await report(client)).statusCode).toBe(500);
  expect(await db.$count(matches)).toBe(0);
  expect(await db.$count(playerMatchStats)).toBe(0);
  expect((await record(host)).eloRating).toBe(1000);
  expect((await poll(host)).statusCode).toBe(409);
  await db.delete(playerStats).where(eq(playerStats.playerId, client.id));
  const pointer = "player:active_match:" + client.id;
  await redis.set(pointer, randomUUID(), "EX", 60);
  expect((await report(client)).statusCode).toBe(404);
  expect(await db.$count(matches)).toBe(0);
  await redis.set(pointer, matchId, "EX", 60);
  const retries = await Promise.all([report(host), report(client, summary(client, host, body.mapName))]);
  expect(retries.map(r => r.statusCode).toSorted()).toEqual([200, 201]);
  for (const retry of retries) expect(retry.json()).toMatchObject({ idempotencyKey: matchId, winnerId: host.id });
  expect(await db.$count(matches)).toBe(1);
  expect((await record(host)).wins).toBe(1);
  expect((await record(client)).losses).toBe(1);
});

test("losing all volatile keys preserves only committed results", async () => {
  const settled = await pair();
  await settled.report(settled.host);
  expect((await settled.report(settled.client)).statusCode).toBe(201);
  const pending = await pair();
  await pending.report(pending.client);
  await redis.del(...[settled, pending].flatMap(m => [
    "match:ticket:" + m.matchId, "match:report:" + m.matchId,
    "player:active_match:" + m.host.id, "player:active_match:" + m.client.id,
  ]));
  expect((await settled.report(settled.host)).statusCode).toBe(200);
  expect((await pending.report(pending.host)).statusCode).toBe(404);
  for (const p of [pending.host, pending.client]) expect((await poll(p)).json()).toMatchObject({ status: "idle" });
  expect(await db.$count(matches)).toBe(1);
});

test("unpublished assignments expire together within 120 seconds without renewal", async () => {
  const { host, client, matchId } = await pair(false);
  await poll(host);
  await poll(client);
  for (const key of ["match:ticket:" + matchId, "player:active_match:" + host.id, "player:active_match:" + client.id]) {
    expect(await redis.ttl(key)).toBeGreaterThan(110);
    expect(await redis.ttl(key)).toBeLessThanOrEqual(120);
  }
});

test.each(["code", "map", "rules", "name", "json"])("invalid cached %s cannot reach the game or renew the lease", async fault => {
  const { host, client, matchId } = await pair();
  const key = "match:ticket:" + matchId;
  await redis.eval(`
    local t = cjson.decode(redis.call("GET", KEYS[1]))
    if ARGV[1] == "code" then t.eosJoinCode = nil end
    if ARGV[1] == "map" then t.mapName = "RetiredArena" end
    if ARGV[1] == "rules" then t.rules.maxRounds = 7 end
    if ARGV[1] == "name" then t.host.username = " " end
    redis.call("SET", KEYS[1], ARGV[1] == "json" and "{" or cjson.encode(t), "EX", 30)
  `, 1, key, fault);
  for (const p of [client, host]) {
    const res = await poll(p);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: { code: "CONFLICT" } });
  }
  expect(await redis.ttl(key)).toBeLessThanOrEqual(30);
});

test("ready polls and replacement codes respect the original eleven-minute cap", async () => {
  const { host, client, matchId } = await pair();
  const key = "match:ticket:" + matchId;
  const keys = [key, "player:active_match:" + host.id, "player:active_match:" + client.id];
  const remaining = Number(await redis.eval(`
    local now = redis.call("TIME")
    local t = cjson.decode(redis.call("GET", KEYS[1]))
    return (t.readyUntilMs or 0) - now[1]*1000 - math.floor(now[2]/1000)
  `, 1, key));
  expect(remaining).toBeGreaterThan(650000);
  expect(remaining).toBeLessThanOrEqual(660000);
  await redis.eval(`
    local t = cjson.decode(redis.call("GET", KEYS[1]))
    t.readyUntilMs = t.readyUntilMs - 630000
    redis.call("SET", KEYS[1], cjson.encode(t), "KEEPTTL")
  `, 1, key);
  const status = (await poll(client)).json<State>();
  expect(status).toMatchObject({ matchId, role: "client", status: "ready", eosJoinCode: "ABC123" });
  expect(status).not.toHaveProperty("readyUntilMs");
  for (const k of keys) expect(await redis.ttl(k)).toBeLessThanOrEqual(30);
  expect((await ranked(host, "session", "POST", { matchId, eosJoinCode: "XYZ321" })).statusCode).toBe(200);
  expect((await poll(host)).json()).toMatchObject({ matchId, role: "host", status: "ready", eosJoinCode: "XYZ321" });
  for (const k of keys) {
    expect(await redis.ttl(k)).toBeLessThanOrEqual(30);
    await redis.pexpire(k, 1);
  }
  await new Promise(resolve => setTimeout(resolve, 20));
  for (const p of [host, client]) expect((await poll(p)).json()).toMatchObject({ status: "idle" });
  expect((await join(client)).json()).toMatchObject({ status: "queued" });
  const rematch = (await join(host)).json<State>();
  expect(rematch).toMatchObject({ status: "matched_client", opponent: { id: client.id } });
  expect(rematch.matchId).not.toBe(matchId);
});

test("a status poll cannot renew a reporting pair", async () => {
  const { host, client, report, matchId } = await pair();
  expect((await report(host)).statusCode).toBe(202);
  const keys = ["match:ticket:" + matchId, "player:active_match:" + host.id, "player:active_match:" + client.id];
  for (const key of keys) await redis.expire(key, 200);
  expect((await poll(client)).json()).toMatchObject({ status: "ready" });
  for (const key of keys) expect(await redis.ttl(key)).toBeLessThanOrEqual(200);
});

test("two tied timeouts and one win use the close-match rating", async () => {
  const { host, client, body, report } = await pair();
  const win = { ...body, winnerScore: 1, durationSec: 2 * rules.timeLimitSec };
  expect((await report(host, { ...win, durationSec: win.durationSec - 1 })).statusCode).toBe(400);
  expect((await report(host, win)).statusCode).toBe(202);
  expect((await report(client, win)).statusCode).toBe(201);
  expect(await record(host)).toMatchObject({ eloRating: 1012, wins: 1 });
});

test("client retries alone close a dispute and release both players after grace", async () => {
  const { host, client, report, matchId } = await pair();
  expect((await report(client)).statusCode).toBe(202);
  await new Promise(resolve => setTimeout(resolve, env.REPORT_FORFEIT_GRACE_MS + 20));
  const final = await report(client);
  expect(final.statusCode).toBe(409);
  expect(final.json()).toEqual({ status: "disputed" });
  expect((await report(host)).statusCode).toBe(409);
  for (const p of [host, client]) {
    expect((await poll(p)).json()).toMatchObject({ status: "idle" });
    expect((await record(p)).eloRating).toBe(1000);
  }
  await redis.del("match:ticket:" + matchId);
  expect((await report(client)).statusCode).toBe(404);
  expect(await db.$count(matches)).toBe(0);
});

test("a lone host draw expires disputed and cannot score or clear a rematch", async () => {
  const { host, client, report, body, matchId } = await pair();
  const draw = { ...body, winnerId: null, loserId: null, result: "draw", winnerScore: 0 };
  expect((await report(host, draw)).statusCode).toBe(202);
  await new Promise(resolve => setTimeout(resolve, env.REPORT_FORFEIT_GRACE_MS + 20));
  const retry = await report(host); // A different retry cannot change the first report.
  expect(retry.statusCode).toBe(409);
  expect(retry.json()).toEqual({ status: "disputed" });
  for (const p of [host, client]) {
    expect((await poll(p)).json().status).toBe("idle");
    expect(await record(p)).toMatchObject({ eloRating: 1000, wins: 0, losses: 0 });
  }
  for (const table of [matches, playerMatchStats, playerStats]) expect(await db.$count(table)).toBe(0);
  expect((await join(host)).json().status).toBe("queued");
  const next = (await join(client)).json<State>();
  expect(next.matchId).not.toBe(matchId);
  expect((await report(client, draw)).statusCode).toBe(409);
  expect((await poll(host)).json().matchId).toBe(next.matchId);
});

test("matching draw reports still settle once", async () => {
  const { host, client, report, body } = await pair();
  const draw = { ...body, winnerId: null, loserId: null, result: "draw", winnerScore: 1, loserScore: 1 };
  expect((await report(host, draw)).statusCode).toBe(202);
  expect((await report(client, draw)).statusCode).toBe(201);
  expect((await report(host, draw)).statusCode).toBe(200);
  expect(await db.$count(matches)).toBe(1);
  expect(await db.$count(playerMatchStats)).toBe(2);
});

test("host retry finalizes once after grace, using the first reported stats", async () => {
  const { host, client, report, body, matchId } = await pair();
  expect((await report(host)).statusCode).toBe(202);
  await new Promise(resolve => setTimeout(resolve, env.REPORT_FORFEIT_GRACE_MS + 20));
  const final = await report(host, { ...body, durationSec: 600 });
  expect(final.statusCode).toBe(201);
  expect(final.json()).toMatchObject({ result: "forfeit", winnerId: host.id, durationSec: 240,
    metadata: { forfeitReason: "opponent_no_report", eloBreakdown: { burned: 8, transferA: 16 } }, idempotencyKey: matchId });
  expect((await report(client)).statusCode).toBe(200);
  expect(await record(client)).toMatchObject({ losses: 1, eloRating: 976 });
});

test.each(["valkey", "postgres"])("tiered signed wins use %s positions and preserve metadata", async source => {
  const a = await player(1100), b = await player(900);
  await db.insert(players).values(Array.from({ length: 98 }, (_, i) => ({
    username: "tier" + i, email: i + "@example.invalid", passwordHash: "unused",
  })));
  await db.update(players).set({ wins: 1 });
  await rebuildLeaderboardFromDb();
  if (source === "postgres") await redis.del(leaderboardKey);
  const result = await dedicated(JSON.stringify({ ...summary(a,b), metadata: { venue: "test" } }));
  expect(result.statusCode).toBe(201);
  expect((await db.select().from(matches))[0]?.metadata).toMatchObject({
    venue: "test", eloBreakdown: { source, size: 100, rankA: 1, rankB: 100, kA: 16, kB: 32, burned: 0 },
  });
  const rows = await db.select().from(playerMatchStats);
  expect(rows).toHaveLength(2);
  expect(rows.reduce((sum, row) => sum + row.eloDelta, 0)).toBe(0);
  for (const row of rows) expect(row.eloBefore + row.eloDelta).toBe(row.eloAfter);
  await rebuildLeaderboardFromDb();
});

test("history exposes only public rating fields from the requested player's perspective", async () => {
  const a = await player(1200), b = await player(1000);
  await db.update(players).set({ wins: 1 });
  await rebuildLeaderboardFromDb();
  const result = await dedicated(JSON.stringify({
    ...summary(a, b), result: "forfeit", metadata: { dispute: "private" },
  }));
  expect(result.statusCode).toBe(201);
  const history = async (id = a.id) => {
    const response = await app.inject("/api/v1/players/" + id + "/matches");
    expect(response.statusCode).toBe(200);
    expect(response.body).not.toContain("private");
    return response.json<{ items: { eloBreakdown?: unknown }[] }>().items[0];
  };
  const expectedA = 1 / (1 + 10 ** -0.5);
  for (const p of [a, b]) {
    const item = await history(p.id.toUpperCase());
    expect(item).not.toHaveProperty("metadata");
    expect(item?.eloBreakdown).toEqual({
      model: "bo3-v2", kEffective: 32, movMultiplier: 1,
      expectedScore: p === a ? expectedA : 1 - expectedA,
      forfeitPenaltyBurned: 8, lookupSource: "valkey",
    });
  }
  await db.update(matches).set({ metadata: { eloBreakdown: {
    model: "bo3-v2", effectiveK: 32, margin: 1, expectedA, burned: 8, source: "private",
  } } });
  expect(await history()).not.toHaveProperty("eloBreakdown");
});

test("stale Valkey scores cannot override locked ratings on a floor-limited win", async () => {
  const a = await player(100), b = await player(103);
  await db.update(players).set({ wins: 1 });
  await redis.zadd(leaderboardKey, 2000, a.id, 103, b.id);
  const result = await dedicated(JSON.stringify(summary(a,b)));
  expect(result.statusCode).toBe(201);
  expect(result.json()).toMatchObject({ metadata: { eloBreakdown: {
    source: "postgres", rankA: 2, rankB: 1, transferA: 3, burned: 0,
  } } });
  expect((await record(a)).eloRating).toBe(103);
  expect((await record(b)).eloRating).toBe(100);
});

test("dedicated forfeit burns a penalty without paying it to the winner in slot B", async () => {
  const a = await player(), b = await player();
  const body = summary(a,b);
  const result = await dedicated(JSON.stringify({ ...body, result: "forfeit", winnerId: b.id, loserId: a.id }));
  expect(result.statusCode).toBe(201);
  expect(result.json()).toMatchObject({ metadata: { eloBreakdown: { burned: 8, transferA: -16 } } });
  expect((await record(a)).eloRating).toBe(976);
  expect((await record(b)).eloRating).toBe(1016);
});

test("a failed ladder write recovers existing members in persisted order", async () => {
  const a = await player(995), b = await player(1005);
  await db.update(players).set({ wins: 1 });
  await rebuildLeaderboardFromDb();
  // Force WRONGTYPE during publication, then restore the pre-match snapshot.
  const snapshot = leaderboardKey + ":snapshot";
  await redis.rename(leaderboardKey, snapshot);
  await redis.set(leaderboardKey, "unavailable");
  const payload = JSON.stringify(summary(a, b)), headers = signed(payload);
  try {
    expect((await dedicated(payload, headers)).statusCode).toBe(201);
  } finally {
    await redis.rename(snapshot, leaderboardKey);
  }
  expect((await dedicated(payload, headers)).statusCode).toBe(200);
  expect(await db.$count(matches)).toBe(1);
  for (const [p, rank] of [[a, 1], [b, 2]] as const) {
    const { eloRating, username } = await record(p);
    const expected = { id: p.id, eloRating, rank };
    const history = (await app.inject("/api/v1/players/" + p.id + "/matches")).json();
    expect(history.items).toMatchObject([{ eloAfter: eloRating }]);
    expect((await board("search=" + username)).items).toMatchObject([expected]);
    expect((await app.inject("/api/v1/players/" + p.id)).json()).toMatchObject(expected);
    expect((await board("limit=1&offset=" + (rank - 1))).items).toMatchObject([expected]);
    expect(await redis.zscore(leaderboardKey, p.id)).toBe(String(eloRating));
  }
});

test("ladder recovery keeps a later result and rebuilds missing peers", async () => {
  const a = await player(), b = await player(), c = await player();
  await db.update(players).set({ wins: 1 });
  await redis.set(leaderboardKey, "unavailable");
  expect((await dedicated(JSON.stringify(summary(a, b)))).statusCode).toBe(201);
  expect((await board("")).items).toHaveLength(3);
  await redis.del(leaderboardKey);
  const newer = await dedicated(JSON.stringify(summary(c, a)));
  expect(newer.statusCode).toBe(201);
  expect(newer.json().metadata.eloBreakdown.source).toBe("postgres");
  const current = await record(a);
  const [first, second] = await Promise.all([board(""), board("", a)]);
  expect(first.items).toHaveLength(3);
  expect(second.currentPlayer).toMatchObject({ id: a.id, eloRating: current.eloRating });
  expect(await redis.zscore(leaderboardKey, a.id)).toBe(String(current.eloRating));
  expect(await db.$count(matches)).toBe(2);
});

test("tied ratings produce identical ZREVRANK, page and SQL fallback ranks", async () => {
  const group = await Promise.all([player(), player(), player()]);
  await db.update(players).set({ losses: 1 });
  await rebuildLeaderboardFromDb();
  const url = "/api/v1/leaderboard";
  const cached = (await app.inject(url)).json();
  const ids = group.map(p => p.id).toSorted().toReversed();
  for (const [i,id] of ids.entries()) {
    expect(await redis.zrevrank(leaderboardKey,id)).toBe(i);
    await redis.del(leaderboardKey);
    expect((await app.inject("/api/v1/players/" + id)).json()).toMatchObject({ rank: i + 1 });
    await rebuildLeaderboardFromDb();
  }
  await redis.del(leaderboardKey);
  expect((await app.inject(url)).json()).toEqual(cached);
  await rebuildLeaderboardFromDb();
});

const split = [
  { weapon: "MP7", kills: 1, deaths: 3, headshots: 1 },
  { weapon: "M4A1", kills: 9, deaths: 0, headshots: 3 },
];
function withWeapons(body: ReturnType<typeof summary>) {
  return { ...body, playerStats: [
    { ...body.playerStats[0]!, weaponStats: split },
    { ...body.playerStats[1]!, weaponStats: [
      { weapon: "MP7", kills: 3, deaths: 1, headshots: 1 },
      { weapon: "MP5", kills: 0, deaths: 9, headshots: 0 },
    ] },
  ] };
}

test("both ingestion paths reject malformed or unreconciled weapon breakdowns before settlement", async () => {
  const { body, report, host } = await pair();
  const [first, second] = split;
  for (const weaponStats of [
    [], [{ ...first, weapon: "Unknown" }, second], [first, { ...second, weapon: "MP7" }],
    [{ ...first, kills: 2 }, second], [{ ...first, deaths: 2 }, second], [first, { ...second, headshots: 1 }],
    [{ ...first, headshots: 2 }, { ...second, headshots: 2 }],
    [...split, { weapon: "AK103", kills: 0, deaths: 0, headshots: 0 }],
  ]) {
    const bad = { ...body, playerStats: [{ ...body.playerStats[0], weaponStats }, body.playerStats[1]] };
    expect((await report(host, bad)).statusCode).toBe(400);
    expect((await dedicated(JSON.stringify(bad))).statusCode).toBe(400);
  }
  expect(await db.$count(playerStats)).toBe(0);
  expect(await db.$count(matches)).toBe(0);
});

test("host weapon totals settle once, and reports without weapon stats only advance global and map counters", async () => {
  const { body, report, host, client } = await pair();
  expect((await report(host, withWeapons(body))).statusCode).toBe(202);
  expect(await db.$count(playerStats)).toBe(0);
  expect((await report(client)).statusCode).toBe(201);
  expect((await report(host)).statusCode).toBe(200);
  expect((await dedicated(JSON.stringify(body))).statusCode).toBe(201);
  const profile = (await app.inject("/api/v1/players/" + host.id)).json();
  expect(profile).toMatchObject({
    wins: 2, kd: 10 / 3, winRate: 1,
    byMap: [{ mapName: body.mapName, games: 2, wins: 2, losses: 0, kills: 20, deaths: 6, headshots: 8 }],
    byWeapon: [{ weapon: "M4A1", games: 1, kd: 9, wins: 1 }, { weapon: "MP7", games: 1, kd: 1 / 3 }],
    byMapWeapon: [{ mapName: body.mapName, weapon: "M4A1", games: 1, headshots: 3 },
      { mapName: body.mapName, weapon: "MP7", games: 1, deaths: 3 }],
  });
  expect(await db.$count(playerStats)).toBe(12);
});

const board = async (query: string, viewer?: Player) =>
  (await app.inject({ url: "/api/v1/leaderboard?" + query, headers: viewer?.headers })).json();

test("scoped standings enforce sample size, rank off-page players and use the selected combat totals", async () => {
  const a = await player(), b = await player(), c = await player();
  await rebuildLeaderboardFromDb();
  const data = JSON.stringify(withWeapons(summary(a, b)));
  const headers = signed(data);
  const retries = await Promise.all([dedicated(data, headers), dedicated(data, headers)]);
  expect(retries.map(r => r.statusCode).toSorted()).toEqual([200, 201]);
  for (const filter of ["map=L_Eden", "weapon=MP7", "sort=winRate", "sort=kd"]) {
    expect(await board(filter, a)).toEqual({ items: [], totalPlayers: 0, currentPlayer: null });
  }
  for (let i = 0; i < 4; i++) expect((await dedicated(data)).statusCode).toBe(201);
  expect(await board("sort=elo&limit=1")).toMatchObject({
    totalPlayers: 2, items: [{ id: a.id, kd: 10 / 3, kills: 50, headshots: 20, winRate: 1, wins: 5 }],
  });
  expect(await board("map=L_Eden&limit=1", b)).toMatchObject({
    totalPlayers: 2, items: [{ id: a.id, games: 5 }], currentPlayer: { id: b.id, rank: 2 },
  });
  expect(await board("sort=kd&limit=1", c)).toMatchObject({ items: [{ id: a.id }], currentPlayer: null });
  expect(await board("sort=kd&weapon=MP7&map=L_Eden&limit=1", a)).toMatchObject({
    totalPlayers: 2, items: [{ id: b.id, rank: 1, kd: 3, winRate: 0 }],
    currentPlayer: { id: a.id, rank: 2, kd: 1 / 3, kills: 5, headshots: 5, winRate: 1 },
  });
  expect(await board("sort=winRate&weapon=MP7&offset=1", a)).toMatchObject({
    totalPlayers: 2, items: [{ id: b.id, rank: 2, winRate: 0 }], currentPlayer: { id: a.id, rank: 1 },
  });
  expect(await board("sort=kd&weapon=MP7&map=L_Eden&search=no_such_player", a)).toMatchObject({
    totalPlayers: 0, items: [], currentPlayer: { id: a.id, rank: 2 },
  });
  expect(await board("weapon=MP5")).toMatchObject({ totalPlayers: 1, items: [{ id: b.id, kills: 0 }] });
  expect(await board("sort=kd&weapon=M4A1")).toMatchObject({ totalPlayers: 1, items: [{ id: a.id, kd: 45 }] });
  expect(await board("weapon=MP7&map=L_Nexus")).toEqual({ totalPlayers: 0, items: [] });
  expect(await board("sort=winRate&offset=2")).toEqual({ totalPlayers: 2, items: [] });
  for (const invalid of ["sort=wins", "weapon=AK", "map=Depot"]) {
    expect((await app.inject("/api/v1/leaderboard?" + invalid)).statusCode).toBe(400);
  }
  const cached = await board("");
  await redis.del(leaderboardKey);
  expect(await board("")).toEqual(cached);
  await rebuildLeaderboardFromDb();
});

test("draws count toward K/D but never qualify an account for win rate on their own", async () => {
  const a = await player(), b = await player();
  const body = JSON.stringify({ ...summary(a, b), result: "draw", winnerId: null, loserId: null, winnerScore: 0 });
  for (let i = 0; i < 5; i++) expect((await dedicated(body)).statusCode).toBe(201);
  expect(await redis.zcard(leaderboardKey)).toBe(0);
  await redis.zadd("leaderboard:global", 1000, a.id, 1000, b.id);
  await rebuildLeaderboardFromDb();
  expect(await redis.exists("leaderboard:global")).toBe(0);
  expect(await redis.zcard(leaderboardKey)).toBe(0);
  expect(await board("", a)).toMatchObject({ items: [], totalPlayers: 0, currentPlayer: { rank: null } });
  expect((await app.inject("/api/v1/leaderboard?sort=winRate")).json()).toEqual({ items: [], totalPlayers: 0 });
  expect((await app.inject("/api/v1/leaderboard?sort=kd")).json()).toMatchObject({
    totalPlayers: 2, items: [{ id: a.id, kd: 10 / 3, winRate: 0 }, { id: b.id, kd: 0.3, winRate: 0 }],
  });
});

test("an aggregate write failure rolls back the match, history and ratings together", async () => {
  const a = await player(), b = await player();
  await rebuildLeaderboardFromDb();
  // A real PostgreSQL integer overflow on the final weapon scope forces an abort.
  await db.insert(playerStats).values({
    playerId: b.id, mapName: "L_Eden", weapon: "MP5", games: 2147483647,
    wins: 0, losses: 0, kills: 0, deaths: 0, headshots: 0,
  });
  const result = await dedicated(JSON.stringify(withWeapons(summary(a, b))));
  expect(result.statusCode).toBe(500);
  expect(await db.$count(matches)).toBe(0);
  expect(await db.$count(playerMatchStats)).toBe(0);
  expect(await db.$count(playerStats)).toBe(1);
  expect((await record(a)).eloRating).toBe(1000);
  expect(await redis.zscore(leaderboardKey, a.id)).toBeNull();
});

const allStats = () => db.select().from(playerStats).orderBy(playerStats.playerId, playerStats.mapName);

test("migration backfill reproduces pre-weapon global and map stats including draws", async () => {
  const a = await player(), b = await player();
  await rebuildLeaderboardFromDb();
  for (const body of [summary(a, b), summary(b, a), {
    ...summary(a, b, "L_Nexus"), winnerScore: 0, result: "draw", winnerId: null, loserId: null,
  }]) expect((await dedicated(JSON.stringify(body))).statusCode).toBe(201);
  const expected = await allStats();
  expect(expected).toHaveLength(6);
  await db.delete(playerStats);
  const migration = await readFile(new URL("../migrations/0002_stage1.sql", import.meta.url), "utf8");
  await pool.query(migration.split("--> statement-breakpoint").at(-1)!);
  expect(await allStats()).toEqual(expected);
});

test("curl form DELETE fails before removal, JSON cancellation fences late joins and stale retries", async () => {
  const a = await player();
  const attempt = { attemptId: randomUUID().replace(/-4...-/, "-fabc-") };
  const cancel = () => ranked(a, "queue", "DELETE", attempt);
  const enroll = () => ranked(a, "queue", "POST", attempt);
  expect((await enroll()).json()).toMatchObject({ status: "queued" });
  const rejected = await app.inject({ method: "DELETE", url: "/api/v1/ranked/queue",
    headers: { ...a.headers, "content-type": "application/x-www-form-urlencoded", "content-length": "0" } });
  expect(rejected.statusCode).toBe(415);
  expect(await redis.zcard("queue:ranked")).toBe(1);
  expect(await redis.hlen("queue:ranked:meta")).toBe(1);
  for (const response of [await cancel(), await cancel(), await enroll()]) {
    expect(response.json()).toMatchObject({ status: "idle" });
  }
  expect(await redis.zcard("queue:ranked")).toBe(0);
  expect(await redis.hlen("queue:ranked:meta")).toBe(0);
  expect((await ranked(a, "queue", "POST", { attemptId: randomUUID() })).statusCode).toBe(200);
  expect((await cancel()).statusCode).toBe(409);
  expect((await poll(a)).json()).toMatchObject({ status: "queued" });
  expect((await ranked(a, "queue", "DELETE", { attemptId: "bad" })).statusCode).toBe(400);
  expect((await ranked(a, "queue", "DELETE", {})).statusCode).toBe(204);
});

test("a delayed POST cannot reclaim a superseded queue attempt", async () => {
  const p = await player();
  const old = { attemptId: randomUUID() }, current = { attemptId: randomUUID() };
  for (const body of [old, current, current]) {
    expect((await ranked(p, "queue", "POST", body)).json()).toMatchObject({ status: "queued" });
  }
  expect((await ranked(p, "queue", "POST", old)).json()).toMatchObject({ status: "idle" });
  expect((await ranked(p, "queue", "DELETE", current)).json()).toMatchObject({ status: "idle" });
  expect((await poll(p)).json()).toMatchObject({ status: "idle" });
});

test("concurrent cancellation either wins or returns the same binding assignment", async () => {
  const a = await player(), b = await player();
  const attempt = { attemptId: randomUUID() };
  await ranked(a, "queue", "POST", attempt);
  const [cancelled, joined] = await Promise.all([ranked(a, "queue", "DELETE", attempt), join(b)]);
  const state = cancelled.json<State>();
  if (state.status === "idle") {
    expect(joined.json()).toMatchObject({ status: "queued" });
    expect((await poll(a)).json()).toMatchObject({ status: "idle" });
  } else {
    expect(state.status).toBe("matched_host");
    expect(joined.json<State>().matchId).toBe(state.matchId);
    expect((await poll(a)).json()).toEqual(state);
  }
});

test("ready roles survive restart and cancellation cannot renew a lease or expose a foreign ticket", async () => {
  const { host, client, matchId } = await pair(false);
  const session = { matchId, eosJoinCode: randomUUID().slice(0, 6).toUpperCase() };
  expect((await ranked(host, "session", "POST", session)).statusCode).toBe(200);
  const key = "match:ticket:" + matchId;
  await redis.expire(key, 30);
  for (const [p, role] of [[host, "host"], [client, "client"]] as const) {
    for (const response of [await join(p), await ranked(p, "queue", "DELETE", { attemptId: randomUUID() })]) {
      expect(response.json()).toMatchObject({ status: "ready", matchId, role });
    }
  }
  const other = await player();
  await redis.set("player:active_match:" + other.id, matchId, "EX", 30);
  expect((await poll(other)).statusCode).toBe(409);
  expect(await redis.ttl(key)).toBeLessThanOrEqual(30);
  const ticket = JSON.parse((await redis.get(key))!);
  for (const status of ["finalizing", "disputed", "completed"]) {
    await redis.set(key, JSON.stringify({ ...ticket, status }), "EX", 30);
    expect((await join(host)).statusCode).toBe(409);
  }
  await redis.del(key);
  expect((await poll(host)).json()).toMatchObject({ status: "idle" });
  expect(await redis.exists("player:active_match:" + host.id)).toBe(0);
});

test("immediate rematch keeps fresh pointers across a late report and commits twice", async () => {
  const { host, client, matchId, report } = await pair();
  expect((await report(client)).statusCode).toBe(202);
  expect((await report(host)).statusCode).toBe(201);
  await join(client);
  const next = (await join(host)).json<State>();
  expect(next.matchId).not.toBe(matchId);
  expect((await report(host)).statusCode).toBe(200);
  expect((await ranked(client, "session", "POST", {
    matchId: next.matchId, eosJoinCode: "REM123",
  })).statusCode).toBe(200);
  const payload = { ...summary(client, host, next.mapName), loserScore: 1 };
  for (const p of [client, host]) {
    expect((await poll(p)).json<State>().matchId).toBe(next.matchId);
    const res = await app.inject({ method: "POST", url: "/api/v1/matches/" + next.matchId + "/report",
      headers: p.headers, payload });
    expect(res.statusCode).toBe(p === client ? 202 : 201);
  }
  expect(await db.$count(matches)).toBe(2);
  expect(await record(client)).toMatchObject({ wins: 1, losses: 1 });
});

test.each(["win", "forfeit"])("a missing client report preserves the host's loss by %s", async result => {
  const { host, client, report, body } = await pair();
  const loss = { ...summary(client, host, body.mapName), result };
  expect((await report(host, loss)).statusCode).toBe(202);
  await new Promise(resolve => setTimeout(resolve, env.REPORT_FORFEIT_GRACE_MS + 20));
  const settled = await report(host, loss);
  expect(settled.statusCode).toBe(201);
  expect(settled.json().result).toBe(result);
  expect(settled.json().winnerId === client.id).toBe(true);
  expect((await report(client, loss)).statusCode).toBe(200);
  expect(await record(client)).toMatchObject({ wins: 1, losses: 0 });
});

test("stale deployment settings cannot enable pre-patch clients", () => {
  for (const value of ["", "v0.1.2", "0.1.x", "0.01.2"]) {
    expect(() => parseEnv({ ...process.env, MIN_CLIENT_VERSION: value })).toThrow(/MIN_CLIENT_VERSION/);
  }
  for (const value of [undefined, "0.1.1", "0.1.2", "0.1.3", "0.1.10"]) {
    const config = parseEnv({ ...process.env, MIN_CLIENT_VERSION: value });
    expect(config.MIN_CLIENT_VERSION).toBe(value === "0.1.10" ? value : "0.1.3");
  }
});

test("version validation compares all three numeric components", () => {
  expect(meetsMinimum("0.1.10", "0.1.9")).toBe(true);
  expect(meetsMinimum("0.1.9", "0.1.10")).toBe(false);
  expect(meetsMinimum("1.0.0", "0.10.10")).toBe(true);
  expect(meetsMinimum("0.2.0", "0.1.10")).toBe(true);
  for (const input of ["0.1", "v0.1.2", "0.01.1", "0.1.2-beta", "0.1.2+build", "1.2.3.4", "99999999999999999.0.0"]) {
    expect(clientVersion.safeParse(input).success).toBe(false);
  }
});

test.each([undefined, "0.1.0", "0.1.1", "0.1.x", "0.1.2", "0.1.3", "0.1.10"])("checks game version %s before processing requests", async version => {
  const current = await player();
  const headers: Record<string, string> = { authorization: current.headers.authorization };
  if (version) headers["x-client-version"] = version;
  const routes = [
    ["POST", "auth/register"], ["POST", "auth/login/verify"], ["POST", "auth/oidc/token"],
    ["POST", "auth/password/reset/request"], ["POST", "auth/password/reset/confirm"],
    ["POST", "auth/2fa/request"], ["POST", "auth/2fa/confirm"],
    ["POST", "auth/login"], ["POST", "auth/refresh"], ["POST", "auth/logout"], ["POST", "auth/oidc/guest"],
    ["POST", "ranked/queue"], ["GET", "ranked/status"], ["DELETE", "ranked/queue"],
    ["POST", "ranked/session"], ["POST", "matches/" + randomUUID() + "/report"],
  ] as const;
  for (const [method, path] of routes) {
    const response = await app.inject({ method, url: "/api/v1/" + path,
      headers: path.startsWith("auth/") ? { ...headers, "x-client-type": "ue5" } : headers });
    if (version === "0.1.3" || version === "0.1.10") {
      expect(response.statusCode, path).toBeLessThan(500);
      expect([404, 426, 429], path).not.toContain(response.statusCode);
      continue;
    }
    expect(response.statusCode).toBe(426);
    expect(response.json()).toMatchObject({ error: {
      code: "CLIENT_UPDATE_REQUIRED", minClientVersion: "0.1.3",
      message: "Update ZeroSum to version 0.1.3 or later to play.",
      downloadUrl: "https://zerosum-platform.pages.dev/",
    } });
  }
  if (version !== "0.1.3" && version !== "0.1.10") expect(await redis.zcard("queue:ranked")).toBe(0);
});

test("CORS preflight permits version headers", async () => {
  const response = await app.inject({ method: "OPTIONS", url: "/api/v1/ranked/status", headers: {
    origin: env.CORS_ORIGIN, "access-control-request-method": "GET",
    "access-control-request-headers": "authorization,x-client-type,x-client-version",
  } });
  expect(response.statusCode).toBe(204);
  expect(response.headers["access-control-allow-headers"]).toContain("x-client-version");
});

test("browser login still uses a refresh cookie without game headers", async () => {
  const account = { username: "WebPlayer", email: "web@example.invalid", password: randomUUID() };
  const register = await app.inject({ method: "POST", url: "/api/v1/auth/register", payload: account });
  expect(register.statusCode).toBe(201);
  const login = await app.inject({ method: "POST", url: "/api/v1/auth/login",
    payload: { identifier: account.username, password: account.password } });
  expect(login.statusCode).toBe(200);
  expect(login.json()).not.toHaveProperty("refreshToken");
  expect(login.cookies.some(cookie => cookie.name === "zs_refresh_token" && cookie.httpOnly)).toBe(true);
});

async function signIn(username: string): Promise<Player> {
  const headers = { "x-client-type": "ue5", "x-client-version": "0.1.3" };
  const account = { username, email: username + "@example.invalid", password: randomUUID() };
  const registration = await app.inject({ method: "POST", url: "/api/v1/auth/register", headers, payload: account });
  expect(registration.statusCode).toBe(201);
  const login = await app.inject({ method: "POST", url: "/api/v1/auth/login", headers,
    payload: { identifier: username, password: account.password } });
  expect(login.statusCode).toBe(200);
  const { player: accountPlayer, accessToken } = login.json<{ player: { id: string }; accessToken: string }>();
  return { id: accountPlayer.id, headers: { ...headers, authorization: "Bearer " + accessToken } };
}

test("two 0.1.3 logins pair, recover ready roles, settle once and see updated standings", async () => {
  const host = await signIn("FirstPlayer"), client = await signIn("SecondPlayer");
  const attempt = { attemptId: randomUUID() };
  expect((await ranked(host, "queue", "POST", attempt)).json()).toMatchObject({ status: "queued" });
  const assignment = (await ranked(client, "queue", "POST", { attemptId: randomUUID() })).json<State>();
  expect(assignment.status).toBe("matched_client");
  const { matchId, mapName } = assignment;
  const bound = await ranked(host, "queue", "DELETE", attempt);
  expect(bound.json()).toMatchObject({ status: "matched_host", matchId, mapName, rules });
  const session = { matchId, eosJoinCode: randomUUID().slice(0, 6).toUpperCase() };
  expect((await ranked(host, "session", "POST", session)).statusCode).toBe(200);
  for (const [p, peer, role] of [[host, client, "host"], [client, host, "client"]] as const) {
    const ready = (await poll(p)).json<State & { role: string; eosJoinCode: string }>();
    expect(ready.status).toBe("ready");
    expect(ready.role).toBe(role);
    expect(ready.matchId === matchId && ready.opponent.id === peer.id && ready.eosJoinCode === session.eosJoinCode).toBe(true);
    expect(ready.mapName).toBe(mapName);
  }
  const payload = withWeapons(summary(host, client, mapName));
  for (const [p, status] of [[host, 202], [client, 201], [host, 200]] as const) {
    const result = await app.inject({ method: "POST", url: "/api/v1/matches/" + matchId + "/report",
      headers: p.headers, payload });
    expect(result.statusCode).toBe(status);
  }
  expect(await db.$count(matches)).toBe(1);
  for (const [p, rank, eloRating] of [[host, 1, 1016], [client, 2, 984]] as const) {
    expect((await poll(p)).json()).toMatchObject({ status: "idle" });
    const profile = await app.inject({ url: "/api/v1/players/me", headers: p.headers });
    expect(profile.json()).toMatchObject({ rank, eloRating, wins: Number(rank === 1), losses: Number(rank === 2) });
    expect(await board("", p)).toMatchObject({ totalPlayers: 2, currentPlayer: { rank, eloRating } });
  }
});
