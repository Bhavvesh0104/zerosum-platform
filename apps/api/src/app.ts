import { randomUUID } from "node:crypto";
import cookie from "@fastify/cookie";
import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import rateLimit from "@fastify/rate-limit";
import Fastify from "fastify";
import { sql } from "drizzle-orm";
import { db, pool } from "./db/client.js";
import { benchmarkEnabled, env } from "./env.js";
import { closeRedis, redis } from "./lib/redis.js";
import { registerErrors } from "./middleware/errors.js";
import { authRoutes } from "./modules/auth/routes.js";
import { leaderboardRoutes } from "./modules/leaderboard/routes.js";
import { playerRoutes } from "./modules/players/routes.js";
import { configRoutes } from "./modules/config/ranked.js";
import { matchRoutes } from "./modules/matches/routes.js";
import { rankedRoutes } from "./modules/matchmaking/routes.js";

export function buildApp() {
  const app = Fastify({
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
        "req.headers.authorization", "req.headers.cookie", 'res.headers["set-cookie"]',
        ...["password", "passwordHash", "token", "tokenHash", "refreshToken", "accessToken",
          "JWT_SECRET", "HMAC_SECRET"].flatMap(field => [field, "*." + field, "req.body." + field]),
      ],
    },
  });
  registerErrors(app);
  app.register(helmet);
  app.register(cors, { origin: env.CORS_ORIGIN, credentials: true });
  app.register(cookie);
  app.register(rateLimit, { max: env.NODE_ENV === "test" ? 1000 : 120, timeWindow: "1 minute" });
  app.addHook("onRequest", async (req, reply) => { reply.header("x-request-id", req.id); });
  app.addHook("onClose", async () => {
    await closeRedis();
    await pool.end();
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
  app.register(authRoutes, { prefix: "/api/v1/auth" });
  app.register(playerRoutes, { prefix: "/api/v1" });
  app.register(leaderboardRoutes, { prefix: "/api/v1" });
  app.register(configRoutes, { prefix: "/api/v1" });
  app.register(matchRoutes, { prefix: "/api/v1" });
  app.register(rankedRoutes, { prefix: "/api/v1/ranked" });
  return app;
}
