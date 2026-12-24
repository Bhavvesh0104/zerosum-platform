import { randomUUID, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import cookie from "@fastify/cookie";
import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import rateLimit from "@fastify/rate-limit";
import Fastify, { type FastifyRequest } from "fastify";
import { sql } from "drizzle-orm";
import { db, pool } from "./db/client.js";
import { benchmarkEnabled, env } from "./env.js";
import { closeRedis, redis } from "./lib/redis.js";
import { registerErrors } from "./middleware/errors.js";
import { authRoutes } from "./modules/auth/routes.js";
import { discoveryRoutes } from "./modules/auth/oidc.js";
import { defaultMailer, type Mailer } from "./modules/auth/mail.js";
import { leaderboardRoutes } from "./modules/leaderboard/routes.js";
import { playerRoutes } from "./modules/players/routes.js";
import { configRoutes } from "./modules/config/ranked.js";
import { matchRoutes } from "./modules/matches/routes.js";
import { rankedRoutes } from "./modules/matchmaking/routes.js";

const proxySecret = env.PROXY_SHARED_SECRET && Buffer.from(env.PROXY_SHARED_SECRET);

function resolveClientIp(req: FastifyRequest) {
  const secret = req.headers["x-zerosum-proxy-secret"];
  const forwarded = req.headers["x-zerosum-client-ip"];
  if (!proxySecret || typeof secret !== "string" || typeof forwarded !== "string") return req.ip;

  const supplied = Buffer.from(secret);
  if (supplied.length !== proxySecret.length || !timingSafeEqual(supplied, proxySecret)) return req.ip;
  const ip = forwarded.trim();
  return isIP(ip) !== 0 ? ip : req.ip;
}

export function buildApp(mailer: Mailer = defaultMailer()) {
  const app = Fastify({
    trustProxy: env.TRUST_PROXY_HOPS > 0 ? (_address, hop) => hop < env.TRUST_PROXY_HOPS : false,
    bodyLimit: 16384,
    requestIdHeader: false,
    genReqId(req) {
      const id = req.headers["x-request-id"];
      return typeof id === "string" && /^[\w.-]{1,128}$/.test(id) ? id : randomUUID();
    },
    logger: {
      level: env.NODE_ENV === "test" ? "silent" : benchmarkEnabled ? "warn" : "info",
      serializers: { req: req => ({ method: req.method, url: req.url?.split("?")[0] }) },
      redact: [
        'req.headers["x-zerosum-proxy-secret"]',
        'req.headers["x-zerosum-signature"]', "req.headers.authorization", "req.headers.cookie", 'res.headers["set-cookie"]',
        ...["password", "passwordHash", "token", "tokenHash", "refreshToken", "accessToken",
          "newPassword", "code", "idToken", "OIDC_PRIVATE_KEY", "BREVO_API_KEY",
          "authorization", "cookie", "JWT_SECRET", "HMAC_SECRET", "PROXY_SHARED_SECRET", "DATABASE_URL", "DATABASE_DIRECT_URL", "REDIS_URL"]
          .flatMap(field => [field, "*." + field, "req.body." + field]),
      ],
    },
  });
  registerErrors(app);
  app.register(helmet);
  app.register(cors, { origin: env.CORS_ORIGIN, credentials: true });
  app.register(cookie);
  app.register(rateLimit, {
    keyGenerator: resolveClientIp,
    max: env.NODE_ENV === "test" ? 1000 : 120,
    timeWindow: "1 minute",
  });
  app.addHook("onRequest", async (req, reply) => { reply.header("x-request-id", req.id); });
  app.addHook("onClose", async () => {
    try { await closeRedis(); } finally { await pool.end(); }
  });
  app.get("/health/live", { config: { rateLimit: false } }, async () => ({ status: "ok" }));
  app.get("/health/ready", async (_req, reply) => {
    const [postgres, cache] = await Promise.allSettled([db.execute(sql`select 1`), redis.ping()]);
    const dbOk = postgres.status === "fulfilled";
    const redisOk = cache.status === "fulfilled" && cache.value === "PONG";
    const ready = dbOk && redisOk;
    return reply.code(ready ? 200 : 503).send({
      status: ready ? "ready" : "unavailable",
      db: dbOk ? "ok" : "error", redis: redisOk ? "ok" : "error",
    });
  });
  app.register(discoveryRoutes);
  app.register(authRoutes, { prefix: "/api/v1/auth", mailer });
  app.register(playerRoutes, { prefix: "/api/v1" });
  app.register(leaderboardRoutes, { prefix: "/api/v1" });
  app.register(configRoutes, { prefix: "/api/v1" });
  app.register(matchRoutes, { prefix: "/api/v1" });
  app.register(rankedRoutes, { prefix: "/api/v1/ranked" });
  return app;
}
