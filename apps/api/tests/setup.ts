import { randomBytes } from "node:crypto";
import { Client } from "pg";

// Never inherit deployment credentials for destructive fixture cleanup.
const local = "postgresql://zerosum:zerosum@127.0.0.1:5432/zerosum";
Object.assign(process.env, {
  NODE_ENV: "test",
  MIN_CLIENT_VERSION: "0.1.3",
  OIDC_ISSUER: "https://test.example.com",
  OIDC_AUDIENCE: "zerosum-eos",
  OIDC_PRIVATE_KEY: "",
  BREVO_API_KEY: "",
  BREVO_SENDER_EMAIL: "",
  TRUST_PROXY_HOPS: "1",
  PROXY_SHARED_SECRET: randomBytes(32).toString("hex"),
  ENABLE_BENCHMARK_ROUTES: "false",
  REPORT_FORFEIT_GRACE_MS: "100",
  QUEUE_HEARTBEAT_TTL_MS: "15000",
  DATABASE_URL: local + "_test",
  DATABASE_DIRECT_URL: "",
  REDIS_URL: "redis://127.0.0.1:6379/15",
  JWT_SECRET: randomBytes(32).toString("hex"),
  HMAC_SECRET: randomBytes(32).toString("hex"),
  CORS_ORIGIN: "http://localhost:5173",
  COOKIE_SAME_SITE: "lax",
});

const admin = new Client({ connectionString: local });
await admin.connect();
try {
  const result = await admin.query("SELECT 1 FROM pg_database WHERE datname = 'zerosum_test'");
  if (!result.rowCount) await admin.query("CREATE DATABASE zerosum_test");
} finally {
  await admin.end();
}
await import("../src/db/migrate.js");

export async function reset() {
  const { pool } = await import("../src/db/client.js");
  const { redis } = await import("../src/lib/redis.js");
  if (pool.options.connectionString !== local + "_test" || redis.options.db !== 15) {
    throw new Error("Unexpected test stores");
  }
  await pool.query("TRUNCATE player_stats, player_match_stats, matches, refresh_tokens, players");
  await redis.flushdb();
}
