import { randomBytes } from "node:crypto";
import { Client } from "pg";

// Never inherit deployment credentials for destructive fixture cleanup.
const local = "postgresql://zerosum:zerosum@127.0.0.1:5432/zerosum";
Object.assign(process.env, {
  NODE_ENV: "test",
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
