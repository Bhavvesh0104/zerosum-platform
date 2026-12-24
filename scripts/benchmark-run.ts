import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { env } from "../apps/api/src/env.js";
import { checkLocal } from "../apps/api/tools/local.js";

checkLocal(true);
if (process.env.ENABLE_BENCHMARK_ROUTES !== "true") throw new Error("Enable benchmark routes first");
const { buildApp } = await import("../apps/api/src/app.js");
const app = buildApp();
try {
  await app.listen({ host: "127.0.0.1", port: 39017 });
  const { redis, leaderboardKey } = await import("../apps/api/src/lib/redis.js");
  if (await redis.zcard(leaderboardKey) !== 50000) throw new Error("Seed the benchmark first");
  for (const path of ["benchmark/leaderboard", "leaderboard"]) {
    const res = await app.inject("/api/v1/" + path + "?limit=50&offset=0");
    if (res.statusCode !== 200 || res.json<{ items: unknown[] }>().items.length !== 50) {
      throw new Error("Benchmark preflight failed");
    }
  }
  for (const name of ["leaderboard-pg-baseline", "leaderboard-redis", "match-ingestion"]) {
    const { stdout } = await promisify(execFile)("k6", [
      "run", "--quiet", "--no-usage-report", "--address", "127.0.0.1:0", "../../load-tests/" + name + ".js",
    ], { env: { ...process.env, HMAC_SECRET: env.HMAC_SECRET } });
    console.log(name, stdout.trim());
  }
} finally {
  await app.close();
}
