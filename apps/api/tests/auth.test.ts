import { reset } from "./setup.js";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { createLocalJWKSet, jwtVerify } from "jose";
import { afterAll, beforeEach, expect, test, vi } from "vitest";
import { buildApp } from "../src/app.js";
import { db } from "../src/db/client.js";
import { players, refreshTokens } from "../src/db/schema.js";
import { redis, leaderboardKey } from "../src/lib/redis.js";
import { brevoMailer, inbox } from "../src/modules/auth/mail.js";
import { parseEnv } from "../src/env.js";
import { signingKey } from "../src/modules/auth/oidc.js";
import { sendCode } from "../src/modules/auth/otp.js";

const app = buildApp();
let ip = 0;
beforeEach(async () => {
  await reset();
  inbox.length = 0;
  ip++;
});
afterAll(async () => {
  try { await reset(); } finally { await app.close(); }
});

const account = { username: "Tester", email: "tester@example.com", password: "example-password" };
const credentials = { identifier: account.username, password: account.password };
const ue = { "x-client-type": "ue5", "x-client-version": "0.1.3" };
const bearer = (token: string) => ({ authorization: "Bearer " + token });
const post = (path: string, payload?: object, headers: Record<string, string> = {}) => app.inject({
  method: "POST", url: "/api/v1/auth/" + path, payload, headers: { ...headers, "x-forwarded-for": "192.0.2." + ip },
});
const register = async () => (await post("register", account, ue)).json<{
  player: { id: string }; accessToken: string; refreshToken: string;
}>();
const newest = () => inbox.at(-1)!.code;
const wrong = (value: string) => value === "000000" ? "000001" : "000000";
const requestReset = () => post("password/reset/request", { email: account.email.toUpperCase() });
const confirmReset = (code: string) => post("password/reset/confirm",
  { code, email: account.email, newPassword: "replacement-password" });

async function toggle(token: string, enabled: boolean) {
  const headers = bearer(token);
  const requested = await post("2fa/request", { enabled, password: account.password }, headers);
  expect(requested.statusCode).toBe(202);
  expect(inbox.at(-1)?.purpose).toBe(enabled ? "enable" : "disable");
  const code = newest();
  expect((await post("2fa/confirm", { enabled: !enabled, code }, headers)).statusCode).toBe(401);
  expect((await post("2fa/confirm", { enabled, code }, headers)).statusCode).toBe(204);
  expect((await post("2fa/confirm", { enabled, code }, headers)).statusCode).toBe(401);
}

test("production rejects incomplete settings and malformed or weak keys without echoing secrets", () => {
  const prod = { ...process.env, NODE_ENV: "production", BREVO_API_KEY: "test-only",
    BREVO_SENDER_EMAIL: account.email, OIDC_PRIVATE_KEY: "sensitive-invalid-value" };
  for (const field of ["OIDC_ISSUER", "OIDC_PRIVATE_KEY", "OIDC_AUDIENCE", "BREVO_API_KEY", "BREVO_SENDER_EMAIL"]) {
    expect(() => parseEnv({ ...prod, [field]: "" })).toThrow(/Production requires/);
  }
  expect(() => parseEnv({ ...prod, OIDC_ISSUER: "http://example.com" })).toThrow(/HTTPS/);
  expect(() => signingKey(parseEnv(prod))).toThrow(/^OIDC_PRIVATE_KEY must be a PEM RSA private key of at least 2048 bits$/);
  for (const modulusLength of [1024, 2048]) {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength });
    const pem = privateKey.export({ format: "pem", type: "pkcs8" }).toString();
    const values = parseEnv({ ...prod, OIDC_PRIVATE_KEY: pem.replaceAll("\n", "\\n") });
    if (modulusLength === 1024) expect(() => signingKey(values)).toThrow(/2048/);
    else expect(signingKey(values).equals(privateKey)).toBe(true);
  }
});

test("discovery publishes only public RSA parameters, and signed subjects are EOS-only", async () => {
  const issuer = "https://test.example.com";
  const discovery = (await app.inject("/.well-known/openid-configuration")).json();
  expect(discovery).toMatchObject({ issuer, jwks_uri: issuer + "/.well-known/jwks.json" });
  const jwks = (await app.inject("/.well-known/jwks.json")).json();
  expect(jwks.keys).toEqual([{ kty: "RSA", e: "AQAB", n: expect.any(String),
    alg: "RS256", use: "sig", kid: expect.any(String) }]);
  expect((await post("oidc/token")).statusCode).toBe(401);
  const session = await register();
  for (const guest of [false, true]) {
    const res = guest ? await post("oidc/guest") : await post("oidc/token", undefined, bearer(session.accessToken));
    expect(res.statusCode).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.headers["set-cookie"]).toBeUndefined();
    expect(res.json()).toEqual({ idToken: expect.any(String), expiresIn: 300 });
    const { idToken } = res.json();
    const { payload, protectedHeader } = await jwtVerify(idToken, createLocalJWKSet(jwks),
      { issuer, algorithms: ["RS256"], audience: "zerosum-eos" });
    expect(protectedHeader.kid).toBe(jwks.keys[0].kid);
    expect(payload).toMatchObject({ guest, sub: guest ? expect.stringMatching(/^guest-/) : session.player.id,
      name: guest ? expect.stringMatching(/^Guest-/) : account.username });
    expect(payload.exp! - payload.iat!).toBe(300);
    expect(payload).not.toHaveProperty("email");
    for (const path of ["ranked/queue", "matches/" + randomUUID() + "/report", "auth/oidc/token"]) {
      expect((await app.inject({ method: "POST", url: "/api/v1/" + path, headers: { ...ue, ...bearer(idToken) } })).statusCode).toBe(401);
    }
  }
});

test("guests are unique, rate limited and create no account, session or ladder member", async () => {
  const subjects = new Set();
  for (let n = 0; n < 5; n++) {
    const res = await post("oidc/guest");
    expect(res.statusCode).toBe(200);
    subjects.add(JSON.parse(Buffer.from(res.json().idToken.split(".")[1], "base64url").toString()).sub);
  }
  expect(subjects.size).toBe(5);
  expect((await post("oidc/guest")).statusCode).toBe(429);
  expect(await db.$count(players)).toBe(0);
  expect(await db.$count(refreshTokens)).toBe(0);
  expect(await redis.zcard(leaderboardKey)).toBe(0);
});

test("reset hides membership, consumes one hashed code once and revokes every family", async () => {
  const first = await register();
  const other = await post("login", credentials);
  const unknown = await post("password/reset/request", { email: "unknown@example.com" });
  const known = await requestReset();
  expect(known.statusCode).toBe(202);
  expect(unknown.statusCode).toBe(202);
  expect(unknown.body).toBe(known.body);
  expect(known.json()).toEqual({ status: "accepted" });
  await vi.waitFor(() => expect(inbox).toHaveLength(1));
  const code = newest();
  expect(code).toMatch(/^\d{6}$/);
  const [key] = await redis.keys("otp:reset:*");
  expect(key).not.toContain(account.email);
  const state = await redis.hgetall(key!);
  expect(state.digest).toMatch(/^[a-f0-9]{64}$/);
  expect(Object.values(state)).not.toContain(code);
  expect(await redis.ttl(key!)).toBeGreaterThan(0);
  expect(await redis.ttl(key!)).toBeLessThanOrEqual(600);
  const responses = await Promise.all([confirmReset(code), confirmReset(code)]);
  expect(responses.map(r => r.statusCode).toSorted()).toEqual([204, 401]);
  expect((await post("refresh", { refreshToken: first.refreshToken }, ue)).statusCode).toBe(401);
  expect((await post("refresh", undefined, { cookie: "zs_refresh_token=" + other.cookies[0]!.value })).statusCode).toBe(401);
  expect((await post("login", credentials)).statusCode).toBe(401);
  expect((await post("login", { ...credentials, password: "replacement-password" })).statusCode).toBe(200);
});

test("reset caps guesses, expires in Valkey and silently throttles sends before the IP ceiling", async () => {
  await register();
  await requestReset();
  await vi.waitFor(() => expect(inbox).toHaveLength(1));
  for (let n = 0; n < 5; n++) expect((await confirmReset(wrong(newest()))).statusCode).toBe(401);
  expect((await confirmReset(newest())).statusCode).toBe(401);
  await requestReset();
  await vi.waitFor(() => expect(inbox).toHaveLength(2));
  await redis.pexpire((await redis.keys("otp:reset:*"))[0]!, 1);
  await vi.waitFor(async () => expect(await redis.keys("otp:reset:*")).toHaveLength(0));
  expect((await confirmReset(newest())).statusCode).toBe(401);
  for (let n = 0; n < 3; n++) expect((await requestReset()).statusCode).toBe(202);
  expect((await requestReset()).statusCode).toBe(429);
  await vi.waitFor(async () => {
    const [key] = await redis.keys("mail:reset:*");
    expect(await redis.get(key!)).toBe("5");
    expect(inbox).toHaveLength(3);
  });
});

test("2FA settings require password, account and OTP, login defers both transports until verification", async () => {
  const session = await register();
  const headers = bearer(session.accessToken);
  expect((await post("2fa/request", { enabled: true, password: account.password })).statusCode).toBe(401);
  expect((await post("2fa/request", { enabled: true, password: "wrong" }, headers)).statusCode).toBe(401);
  await toggle(session.accessToken, true);
  expect((await app.inject({ url: "/api/v1/players/me", headers })).json()).toHaveProperty("email2faEnabled", true);
  expect((await app.inject("/api/v1/players/" + session.player.id)).json()).not.toHaveProperty("email2faEnabled");
  let current = session.accessToken;
  for (const client of [ue, {}]) {
    const count = await db.$count(refreshTokens);
    const login = await post("login", credentials, client);
    expect(login.statusCode).toBe(202);
    expect(login.headers["set-cookie"]).toBeUndefined();
    expect(login.json()).toEqual({ status: "email_code_required", challengeId: expect.any(String) });
    expect(await db.$count(refreshTokens)).toBe(count);
    const body = { challengeId: login.json().challengeId, code: newest() };
    expect((await post("login/verify", { ...body, code: wrong(body.code) }, client)).statusCode).toBe(401);
    const result = await post("login/verify", body, client);
    expect(result.statusCode).toBe(200);
    expect(result.json().accessToken).toBeTruthy();
    if (client === ue) {
      expect((await app.inject({ url: "/api/v1/players/me", headers })).statusCode).toBe(401);
      current = result.json().accessToken;
      expect(result.json().refreshToken).toHaveLength(43);
      expect(result.headers["set-cookie"]).toBeUndefined();
    } else {
      expect(result.json()).not.toHaveProperty("refreshToken");
      expect(result.cookies[0]).toMatchObject({ name: "zs_refresh_token", httpOnly: true });
    }
    expect((await post("login/verify", body, client)).statusCode).toBe(401);
  }
  await toggle(current, false);
  expect((await post("login", credentials)).statusCode).toBe(200);
});

test("login OTP attempts, expiry, resend limits and password reset invalidate pending challenges", async () => {
  const session = await register();
  await toggle(session.accessToken, true);
  async function challenge() {
    const response = await post("login", credentials);
    expect(response.statusCode).toBe(202);
    return { challengeId: response.json().challengeId, code: newest() };
  }
  const first = await challenge();
  const [key] = await redis.keys("otp:login:*");
  expect(await redis.ttl(key!)).toBeGreaterThan(0);
  expect((await redis.hget(key!, "digest"))).toHaveLength(64);
  for (let n = 0; n < 5; n++) {
    expect((await post("login/verify", { ...first, code: wrong(first.code) })).statusCode).toBe(401);
  }
  expect((await post("login/verify", first)).statusCode).toBe(401);
  const second = await challenge();
  await redis.expire((await redis.keys("otp:login:*"))[0]!, 0);
  expect((await post("login/verify", second)).statusCode).toBe(401);
  const third = await challenge();
  expect((await post("login", credentials)).statusCode).toBe(429);
  await requestReset();
  await vi.waitFor(() => expect(inbox.at(-1)?.purpose).toBe("reset"));
  expect((await confirmReset(newest())).statusCode).toBe(204);
  expect((await post("login/verify", third)).statusCode).toBe(401);
  expect(await db.$count(refreshTokens)).toBe(1);
});

test("the shared free-tier email budget fails closed", async () => {
  const session = await register();
  await redis.set("mail:budget", 300, "EX", 3600);
  const result = await post("2fa/request", { enabled: true, password: account.password }, bearer(session.accessToken));
  expect(result.statusCode).toBe(503);
  expect(inbox).toHaveLength(0);
  expect(await redis.keys("otp:*")).toHaveLength(0);
});

test("Brevo adapter posts the transactional format over loopback and sanitizes delivery failure", async () => {
  const received: unknown[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    received.push([req.method, req.headers["api-key"], JSON.parse(body)]);
    res.writeHead(received.length === 1 ? 201 : 500).end("private provider detail");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Missing receiver");
    const mail = brevoMailer("test-key", account.email, "http://127.0.0.1:" + addr.port);
    const message = { email: "user@example.com", purpose: "login" as const, code: "001234" };
    await mail(message);
    expect(received[0]).toMatchObject(["POST", "test-key", {
      sender: { email: account.email }, to: [{ email: message.email }], textContent: expect.stringContaining("001234"),
    }]);
    await expect(mail(message)).rejects.toThrow(/^Email delivery failed$/);
    await register();
    const [row] = await db.select().from(players);
    await expect(sendCode(mail, "reset", account.email, row!)).rejects.toMatchObject({ statusCode: 503 });
    expect(await redis.keys("otp:*")).toHaveLength(0);
  } finally { server.close(); }
});
