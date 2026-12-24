import argon2 from "argon2";
import { eq } from "drizzle-orm";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { db } from "../../db/client.js";
import { players } from "../../db/schema.js";
import { env } from "../../env.js";
import { leaderboardKey, rebuildLeaderboardFromDb, redis } from "../../lib/redis.js";
import { ApiError } from "../../middleware/errors.js";
import { consume, identity, issue, maxAge } from "./tokens.js";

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

export async function authRoutes(app: FastifyInstance) {
  const dummy = await argon2.hash("missing account", hashing);
  app.addHook("onRequest", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    if (req.headers.origin !== undefined && req.headers.origin !== env.CORS_ORIGIN) {
      throw new ApiError(403, "FORBIDDEN", "Origin denied");
    }
  });
  const config = { rateLimit: { max: env.NODE_ENV === "test" ? 1000 : 10, timeWindow: "1 minute" } };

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
    const [row] = await db.select({ ...identity, passwordHash: players.passwordHash }).from(players)
      .where(identifier.includes("@") ? eq(players.email, identifier.toLowerCase()) : eq(players.username, identifier));
    const valid = await argon2.verify(row?.passwordHash ?? dummy, password);
    if (!row || !valid) throw new ApiError(401, "INVALID_CREDENTIALS", "Invalid credentials");
    const { passwordHash: _hash, ...player } = row;
    return respond(req, reply, await issue(db, player));
  });

  app.post("/refresh", { config }, async (req, reply) => {
    const raw = readToken(req);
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
