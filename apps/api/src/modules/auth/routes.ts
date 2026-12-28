import { randomUUID } from "node:crypto";
import argon2 from "argon2";
import { and, eq, isNull } from "drizzle-orm";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { db } from "../../db/client.js";
import { players, refreshTokens } from "../../db/schema.js";
import { env } from "../../env.js";
import { leaderboardKey, rebuildLeaderboardFromDb, redis } from "../../lib/redis.js";
import { requireClientVersion } from "../../middleware/client-version.js";
import { ApiError } from "../../middleware/errors.js";
import { authenticate, consume, identity, issue, maxAge } from "./tokens.js";
import { oidcRoutes } from "./oidc.js";
import type { Mailer } from "./mail.js";
import { binding, code, invalidCode, sendCode, verifyCode } from "./otp.js";

const hashing = { type: argon2.argon2id, memoryCost: 19456, timeCost: 2, parallelism: 1 };
const registration = z.strictObject({
  username: z.string().regex(/^[a-zA-Z0-9_]{3,32}$/),
  email: z.string().trim().toLowerCase().max(255).pipe(z.email()),
  password: z.string().min(8).max(1024),
});
const login = z.strictObject({
  identifier: z.string().trim().min(1).max(255),
  password: z.string().max(1024),
});

const cookie = "zs_refresh_token";
const options = {
  path: "/api/v1/auth",
  httpOnly: true,
  secure: env.NODE_ENV === "production" || env.COOKIE_SAME_SITE === "none",
  sameSite: env.COOKIE_SAME_SITE,
};
const ue5 = (req: FastifyRequest) => req.headers["x-client-type"] === "ue5";

function readToken(req: FastifyRequest) {
  if (ue5(req)) return z.strictObject({ refreshToken: z.string().min(1).max(256) }).parse(req.body).refreshToken;
  z.strictObject({}).optional().parse(req.body);
  return req.cookies[cookie];
}

function respond(req: FastifyRequest, reply: FastifyReply, session: Awaited<ReturnType<typeof issue>>) {
  if (ue5(req)) return reply.send(session);
  const { refreshToken, ...body } = session;
  return reply.setCookie(cookie, refreshToken, { ...options, maxAge }).send(body);
}

const account = { ...identity, passwordHash: players.passwordHash, email2faEnabled: players.email2faEnabled };
type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

// Recheck after acquiring the same lock as refresh rotation. Password changes
// invalidate pending logins, including those already through Argon2 verification.
async function lockedAccount(tx: Transaction, proof: { id: string; binding: string }) {
  const [row] = await tx.select(account).from(players).where(eq(players.id, proof.id)).for("update");
  if (!row || binding(row) !== proof.binding) throw invalidCode();
  const { passwordHash: _hash, email2faEnabled: _enabled, ...player } = row;
  return player;
}

export async function authRoutes(app: FastifyInstance, { mailer }: { mailer: Mailer }) {
  const dummy = await argon2.hash("missing account", hashing);
  app.addHook("onRequest", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    if (req.headers.origin !== undefined && req.headers.origin !== env.CORS_ORIGIN) {
      throw new ApiError(403, "FORBIDDEN", "Origin denied");
    }
    if (ue5(req)) return requireClientVersion(req, reply);
  });
  const config = { rateLimit: { max: env.NODE_ENV === "test" ? 1000 : 10, timeWindow: "1 minute" } };
  app.register(oidcRoutes, { prefix: "/oidc" });

  app.post("/register", { config }, async (req, reply) => {
    const { username, email, password } = registration.parse(req.body);
    const passwordHash = await argon2.hash(password, hashing);
    const session = await db.transaction(async tx => {
      const [player] = await tx.insert(players).values({ username, email, passwordHash })
        .onConflictDoNothing().returning(identity);
      if (!player) throw new ApiError(409, "CONFLICT", "Username or email already registered");
      return issue(tx, player);
    });
    try {
      const { id, eloRating } = session.player;
      const batch = await redis.multi().zadd(leaderboardKey, "NX", eloRating, id).zcard(leaderboardKey).exec();
      if (!batch || batch.some(([error]) => error)) throw new Error("Leaderboard seed failed");
      // Registration may be the first write after eviction of the entire ladder.
      if (batch[1]?.[1] === 1) await rebuildLeaderboardFromDb();
    } catch {
      req.log.warn("Leaderboard seed failed");
    }
    return respond(req, reply.code(201), session);
  });

  app.post("/login", { config }, async (req, reply) => {
    const { identifier, password } = login.parse(req.body);
    const [row] = await db.select(account).from(players)
      .where(identifier.includes("@") ? eq(players.email, identifier.toLowerCase()) : eq(players.username, identifier));
    const valid = await argon2.verify(row?.passwordHash ?? dummy, password);
    if (!row || !valid) throw new ApiError(401, "INVALID_CREDENTIALS", "Invalid credentials");
    if (row.email2faEnabled) {
      const challengeId = randomUUID();
      await sendCode(mailer, "login", challengeId, row);
      return reply.code(202).send({ status: "email_code_required", challengeId });
    }
    const proof = { id: row.id, binding: binding(row) };
    return respond(req, reply, await db.transaction(async tx => issue(tx, await lockedAccount(tx, proof))));
  });

  const verify = { config: { rateLimit: { max: 15, timeWindow: 60000 } } };
  const request = { config: { rateLimit: { max: 5, timeWindow: 60000 } } };
  app.post("/login/verify", verify, async (req, reply) => {
    const body = z.strictObject({ challengeId: z.uuid(), code }).parse(req.body);
    const proof = await verifyCode("login", body.challengeId, body.code);
    const session = await db.transaction(async tx => issue(tx, await lockedAccount(tx, proof)));
    return respond(req, reply, session);
  });

  const emailField = registration.shape.email;
  app.post("/password/reset/request", request, async (req, reply) => {
    const { email } = z.strictObject({ email: emailField }).parse(req.body);
    // The response never waits for user lookup, account throttling or Brevo.
    reply.code(202).send({ status: "accepted" });
    try {
      const [row] = await db.select(account).from(players).where(eq(players.email, email));
      if (row) await sendCode(mailer, "reset", email, row);
    } catch (error) {
      if (!(error instanceof ApiError && error.statusCode === 429)) req.log.warn("Reset email unavailable");
    }
  });

  app.post("/password/reset/confirm", verify, async (req, reply) => {
    const body = z.strictObject({ email: emailField, code, newPassword: registration.shape.password }).parse(req.body);
    const proof = await verifyCode("reset", body.email, body.code);
    const passwordHash = await argon2.hash(body.newPassword, hashing);
    await db.transaction(async tx => {
      const player = await lockedAccount(tx, proof);
      await tx.update(players).set({ passwordHash }).where(eq(players.id, player.id));
      await tx.update(refreshTokens).set({ revokedAt: new Date() })
        .where(and(eq(refreshTokens.playerId, player.id), isNull(refreshTokens.revokedAt)));
    });
    return reply.code(204).send();
  });

  app.post("/2fa/request", request, async (req, reply) => {
    const id = await authenticate(req.headers.authorization);
    const { enabled, password } = z.strictObject({ enabled: z.boolean(), password: login.shape.password }).parse(req.body);
    const [row] = await db.select(account).from(players).where(eq(players.id, id));
    if (!row || !await argon2.verify(row.passwordHash, password)) {
      throw new ApiError(401, "INVALID_CREDENTIALS", "Invalid credentials");
    }
    if (row.email2faEnabled === enabled) throw new ApiError(409, "CONFLICT", "Setting unchanged");
    await sendCode(mailer, enabled ? "enable" : "disable", id, row);
    return reply.code(202).send({ status: "email_code_required" });
  });

  app.post("/2fa/confirm", verify, async (req, reply) => {
    const id = await authenticate(req.headers.authorization);
    const body = z.strictObject({ enabled: z.boolean(), code }).parse(req.body);
    const proof = await verifyCode(body.enabled ? "enable" : "disable", id, body.code);
    await db.transaction(async tx => {
      await lockedAccount(tx, proof);
      await tx.update(players).set({ email2faEnabled: body.enabled }).where(eq(players.id, id));
    });
    return reply.code(204).send();
  });

  app.post("/refresh", { config }, async (req, reply) => {
    const raw = readToken(req);
    // Browsers restore on every page load, including first visits without a cookie.
    if (!raw && !ue5(req) && (req.query as { optional?: string }).optional === "1") {
      return reply.code(204).send();
    }
    const session = raw && await consume(raw, "refresh");
    if (!session) {
      if (!ue5(req)) reply.clearCookie(cookie, options);
      throw new ApiError(401, "INVALID_REFRESH", "Invalid refresh token");
    }
    return respond(req, reply, session);
  });

  app.post("/logout", { config }, async (req, reply) => {
    const raw = readToken(req);
    if (raw) await consume(raw, "logout");
    if (!ue5(req)) reply.clearCookie(cookie, options);
    return reply.code(204).send();
  });
}
