import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";
import { env } from "../env.js";

const pool = new Pool({
  connectionString: env.DATABASE_DIRECT_URL ?? env.DATABASE_URL,
  max: 1,
  connectionTimeoutMillis: 10000,
});

try {
  await migrate(drizzle(pool), { migrationsFolder: "./migrations" });
  console.log("PostgreSQL migrations applied.");
} finally {
  await pool.end();
}
