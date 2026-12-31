import { reset } from "./setup.js";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeEach, expect, test, vi } from "vitest";
import { buildApp } from "../src/app.js";
import { env } from "../src/env.js";
import { db } from "../src/db/client.js";
import { matches, playerMatchStats, players } from "../src/db/schema.js";
import { leaderboardKey, redis } from "../src/lib/redis.js";

const app = buildApp();
const ue = { "x-client-type": "ue5", "x-client-version": "0.1.3" };
const account = { username: "Player_1", email: "Test@Example.com", password: "secure_example" };
const credentials = { identifier: account.username, password: account.password };
type Session = { accessToken: string; player: { id: string }; refreshToken?: string };
type Board = { items: { id: string; rank: number }[]; currentPlayer?: { id: string; rank: number | null } };
type History = { items: { matchId: string }[]; nextCursor: string | null };

async function post(path: string, payload?: object, headers: Record<string, string> = {}) {
  return app.inject({ method: "POST", url: "/api/v1/auth/" + path, headers, payload });
}
const web = (token: string) => ({ cookie: "zs_refresh_token=" + token });
const bearer = (token: string) => ({ authorization: "Bearer " + token });

beforeEach(reset);
afterAll(async () => {
  try {
    await reset();
  } finally {
    await app.close();
  }
});

async function remaining(chain: string, ip: string, credential?: string) {
  const response = await post("refresh", undefined, {
    "x-forwarded-for": chain,
    "x-zerosum-client-ip": ip,
    ...(credential ? { "x-zerosum-proxy-secret": credential } : {}),
  });
  expect(response.statusCode).toBe(401);
  return Number(response.headers["x-ratelimit-remaining"]);
}

test("auth limits use authenticated Pages IPs or the closest forwarded hop", async () => {
  const secret = env.PROXY_SHARED_SECRET;
  if (!secret) throw new Error("Missing test proxy secret");
  const chain = "192.0.2.1, 203.0.113.8";
  expect(await remaining(chain, "198.51.100.1", secret)).toBe(999);
  expect(await remaining(chain, "2001:db8::1", secret)).toBe(999);
  expect(await remaining(chain, "198.51.100.1", secret)).toBe(998);

  expect(await remaining(chain, "198.51.100.1")).toBe(999);
  expect(await remaining("192.0.2.2, 203.0.113.8", "2001:db8::1", "x".repeat(secret.length))).toBe(998);
  expect(await remaining(chain, "198.51.100.2", "short")).toBe(997);
  expect(await remaining(chain, "invalid", secret)).toBe(996);
  expect(await remaining("192.0.2.1, 203.0.113.9", "198.51.100.1")).toBe(999);
  expect(await remaining(chain, "203.0.113.8", secret)).toBe(995);
});

test("liveness and readiness", async () => {
  const live = await app.inject("/health/live");
  expect(live.statusCode).toBe(200);
  expect(live.json()).toEqual({ status: "ok" });
  const ready = await app.inject("/health/ready");
  expect(ready.statusCode).toBe(200);
  expect(ready.json()).toEqual({ status: "ready", db: "ok", redis: "ok" });
});

test("web cookie lifecycle and authenticated profile", async () => {
  const registered = await post("register", account);
  expect(registered.statusCode).toBe(201);
  expect(registered.cookies[0]).toMatchObject({
    name: "zs_refresh_token", httpOnly: true, path: "/api/v1/auth", sameSite: "Lax",
  });
  expect(registered.json()).not.toHaveProperty("refreshToken");
  const login = await post("login", { ...credentials, identifier: account.email });
  expect(login.statusCode).toBe(200);
  expect(login.json()).not.toHaveProperty("refreshToken");
  const me = await app.inject({ url: "/api/v1/players/me", headers: bearer(login.json<Session>().accessToken) });
  expect(me.statusCode).toBe(200);
  expect(me.json()).toMatchObject({ email: "test@example.com", rank: null, eloRating: 1000, winRate: 0 });
  expect(me.json()).not.toHaveProperty("passwordHash");
  const old = login.cookies[0]!.value;
  const rotated = await post("refresh", undefined, web(old));
  expect(rotated.statusCode).toBe(200);
  expect(rotated.json()).not.toHaveProperty("refreshToken");
  const current = rotated.cookies[0]!.value;
  expect(current).not.toBe(old);
  const logout = await post("logout", undefined, web(current));
  expect(logout.statusCode).toBe(204);
  expect(logout.cookies[0]?.value).toBe("");
  expect((await post("refresh", undefined, web(current))).statusCode).toBe(401);
});

test("replay revokes descendants and preserves a separate login", async () => {
  const first = (await post("register", account)).cookies[0]!.value;
  const separate = (await post("login", credentials)).cookies[0]!.value;
  const next = (await post("refresh", undefined, web(first))).cookies[0]!.value;
  const replay = await post("refresh", undefined, web(first));
  expect(replay.statusCode).toBe(401);
  expect(replay.cookies[0]?.value).toBe("");
  expect((await post("refresh", undefined, web(next))).statusCode).toBe(401);
  expect((await post("refresh", undefined, web(separate))).statusCode).toBe(200);
});

test("two simultaneous rotations cannot leave a surviving token", async () => {
  const first = (await post("register", account)).cookies[0]!.value;
  const responses = await Promise.all([1, 2].map(() => post("refresh", undefined, web(first))));
  expect(responses.map(r => r.statusCode).toSorted()).toEqual([200, 401]);
  const next = responses.find(r => r.statusCode === 200)!.cookies[0]!.value;
  expect((await post("refresh", undefined, web(next))).statusCode).toBe(401);
});

test("a new game login replaces the earlier device without signing out the browser", async () => {
  const first = (await post("register", account, ue)).json<Session>();
  const browser = await post("login", credentials);
  const queue = (session: Session, method: "POST" | "GET" | "DELETE") => app.inject({
    method, url: "/api/v1/ranked/" + (method === "GET" ? "status" : "queue"),
    headers: { ...ue, ...bearer(session.accessToken) },
  });
  expect((await queue(first, "POST")).statusCode).toBe(200);
  const second = (await post("login", credentials, ue)).json<Session>();
  expect((await queue(second, "POST")).statusCode).toBe(200);
  for (const verb of ["GET", "DELETE", "POST"] as const) {
    expect((await queue(first, verb)).statusCode).toBe(401);
  }
  for (const path of ["ranked/session", "matches/" + randomUUID() + "/report", "auth/oidc/token"]) {
    const rejected = await app.inject({ method: "POST", url: "/api/v1/" + path,
      headers: { ...ue, ...bearer(first.accessToken) }, payload: {} });
    expect(rejected.statusCode).toBe(401);
  }
  expect((await post("refresh", { refreshToken: first.refreshToken }, ue)).statusCode).toBe(401);
  expect((await post("logout", { refreshToken: first.refreshToken }, ue)).statusCode).toBe(204);
  expect((await queue(second, "GET")).json().status).toBe("queued");
  expect(await redis.zcard("queue:ranked")).toBe(1);
  expect((await post("refresh", { refreshToken: second.refreshToken }, ue)).statusCode).toBe(200);
  expect((await post("refresh", undefined, web(browser.cookies[0]!.value))).statusCode).toBe(200);
  expect((await queue(browser.json<Session>(), "POST")).statusCode).toBe(401);
});

test("concurrent game logins leave one session and a failed login cannot replace it", async () => {
  await post("register", account);
  const responses = await Promise.all([post("login", credentials, ue), post("login", credentials, ue)]);
  expect(responses.map(r => r.statusCode)).toEqual([200, 200]);
  expect((await post("login", { ...credentials, password: "wrong" }, ue)).statusCode).toBe(401);
  const states = await Promise.all(responses.map(async response => {
    const { accessToken, refreshToken } = response.json<Session>();
    const me = await app.inject({ url: "/api/v1/players/me", headers: bearer(accessToken) });
    const refresh = await post("refresh", { refreshToken }, ue);
    expect(refresh.statusCode).toBe(me.statusCode);
    return me.statusCode;
  }));
  expect(states.toSorted()).toEqual([200, 401]);
});

test("UE5 uses only JSON throughout", async () => {
  const registered = await post("register", account, ue);
  expect(registered.statusCode).toBe(201);
  expect(registered.json<Session>().refreshToken).toHaveLength(43);
  const login = await post("login", credentials, ue);
  const refreshToken = login.json<Session>().refreshToken;
  expect(refreshToken).toHaveLength(43);
  const next = await post("refresh", { refreshToken }, ue);
  expect(next.statusCode).toBe(200);
  const current = next.json<Session>().refreshToken;
  expect(current).toHaveLength(43);
  expect(current).not.toBe(refreshToken);
  const logout = await post("logout", { refreshToken: current }, ue);
  expect(logout.statusCode).toBe(204);
  for (const r of [registered, login, next, logout]) expect(r.headers["set-cookie"]).toBeUndefined();
  expect((await post("refresh", { refreshToken: current }, ue)).statusCode).toBe(401);
});

test("validation, auth failures, origin and conflict responses are sanitized", async () => {
  const bad = await post("register", { ...account, extra: true }, { "x-request-id": "req-42" });
  expect(bad.statusCode).toBe(400);
  expect(bad.json()).toMatchObject({ error: { requestId: "req-42", code: "VALIDATION" } });
  expect(bad.body).not.toContain(account.password);
  expect((await post("register", account, { origin: "https://invalid.example" })).statusCode).toBe(403);
  await post("register", account);
  expect((await post("register", account)).statusCode).toBe(409);
  for (const identifier of ["unknown", account.username]) {
    const failed = await post("login", { identifier, password: "incorrect" });
    expect(failed.statusCode).toBe(401);
    expect(failed.json()).toMatchObject({ error: { message: "Invalid credentials" } });
  }
  expect((await app.inject("/api/v1/players/me")).statusCode).toBe(401);
  expect((await app.inject("/api/v1/leaderboard?limit=101")).statusCode).toBe(400);
});

async function seed() {
  const [a, b] = await db.insert(players).values(["alpha", "bravo"].map((username, index) => ({
    username, email: username + "@example.com", passwordHash: "unused", losses: 1, eloRating: 900 + index * 300,
  }))).returning({ id: players.id });
  if (!a || !b) throw new Error("Missing fixture");
  return [a.id, b.id] as const;
}

test("registration never seeds the ladder and fallback pagination counts only decided records", async () => {
  await seed();
  expect((await post("register", account)).statusCode).toBe(201);
  const page = await app.inject("/api/v1/leaderboard?limit=1");
  expect(page.json()).toMatchObject({ totalPlayers: 2, items: [{ username: "bravo" }] });
});

test("empty leaderboard pages retain the population with and without cache", async () => {
  const url = "/api/v1/leaderboard?offset=2&limit=2";
  expect((await app.inject(url)).json()).toEqual({ items: [], totalPlayers: 0 });
  await seed();
  expect((await app.inject(url)).json()).toEqual({ items: [], totalPlayers: 2 });
  await vi.waitFor(async () => expect(await redis.zcard(leaderboardKey)).toBe(2));
  expect((await app.inject(url)).json()).toEqual({ items: [], totalPlayers: 2 });
});

test("Redis order, current player, SQL fallback and async repopulation", async () => {
  const session = (await post("register", account)).json<Session>();
  const profile = await app.inject("/api/v1/players/" + session.player.id);
  expect(profile.statusCode).toBe(200);
  expect(profile.json()).toMatchObject({ rank: null, wins: 0, losses: 0 });
  const [a, b] = await seed();
  expect(await redis.zscore(leaderboardKey, session.player.id)).toBeNull();
  await redis.zadd(leaderboardKey, 1500, a, 1200, b);
  const url = "/api/v1/leaderboard";
  const cached = await app.inject({ url: url + "?limit=2", headers: bearer(session.accessToken) });
  expect(cached.json()).toHaveProperty("totalPlayers", 2);
  expect(cached.json<Board>().items.map(row => row.id)).toEqual([a, b]);
  expect(cached.json<Board>().currentPlayer).toMatchObject({ id: session.player.id, rank: null });
  await redis.del(leaderboardKey);
  const fallback = await app.inject(url);
  expect(fallback.json()).toHaveProperty("totalPlayers", 2);
  expect(fallback.json()).toMatchObject({ items: [{ id: b, rank: 1 }, { id: a, rank: 2, eloRating: 900 }] });
  const search = await app.inject({ url: url + "?search=Player_1", headers: bearer(session.accessToken) });
  expect(search.json()).toMatchObject({ items: [], totalPlayers: 0, currentPlayer: { rank: null } });
  await vi.waitFor(async () => expect(await redis.zrevrange(leaderboardKey, 0, -1)).toEqual([b, a]));
});

test("public profile and history preserve timestamp ties across page boundaries", async () => {
  const [a, b] = await seed();
  const url = "/api/v1/players/" + a;
  const profile = await app.inject(url);
  expect(profile.json()).toMatchObject({ id: a, rank: 2 });
  expect(profile.json()).not.toHaveProperty("email");
  expect(profile.json()).not.toHaveProperty("passwordHash");
  const ids = [randomUUID(), randomUUID(), randomUUID(), randomUUID()].toSorted().toReversed();
  for (const [i, id] of ids.entries()) {
    const playedAt = i === 3 ? new Date("2025-01-02") : sql`'2025-01-01T00:00:00.123456Z'::timestamptz`;
    await db.insert(matches).values({
      id, idempotencyKey: id, playerAId: a, playerBId: b, winnerId: a, playedAt,
      winnerScore: 5, loserScore: 2, durationSec: 100, mapName: i === 3 ? "L_Nexus" : "L_Eden",
    });
    await db.insert(playerMatchStats).values({
      matchId: id, playerId: a, playedAt, kills: 5, deaths: 2, headshots: 3,
      eloBefore: 1000, eloAfter: 1016, eloDelta: 16,
    });
  }
  const history = url + "/matches?limit=2";
  expect((await app.inject(history + "&map=L_Nexus")).json()).toMatchObject({
    items: [{ matchId: ids[3], opponent: { id: b, username: "bravo" } }], nextCursor: null,
  });
  expect((await app.inject(history + "&map=unknown")).statusCode).toBe(400);
  const first = (await app.inject(history)).json<History>();
  expect(first.items.map(row => row.matchId)).toEqual([ids[3], ids[0]]);
  const second = (await app.inject(history + "&cursor=" + first.nextCursor)).json<History>();
  expect(second.items.map(row => row.matchId)).toEqual([ids[1], ids[2]]);
  expect(second.nextCursor).toBeNull();
  expect((await app.inject(history + "&cursor=broken")).statusCode).toBe(400);
});

test("player search keeps rank, treats underscores literally and counts off-page results", async () => {
  await seed();
  const url = "/api/v1/leaderboard?search=";
  expect((await app.inject(url + "LPH")).json()).toMatchObject({ totalPlayers: 1, items: [{ rank: 2, username: "alpha" }] });
  expect((await app.inject(url + "_")).json()).toEqual({ totalPlayers: 0, items: [] });
  expect((await app.inject(url + "a&offset=2")).json()).toEqual({ totalPlayers: 2, items: [] });
});
