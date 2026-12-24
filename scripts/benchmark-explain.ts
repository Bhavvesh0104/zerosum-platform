import { checkLocal, localClient } from "../apps/api/tools/local.js";

checkLocal(true);
const { historyQuery } = await import("../apps/api/src/modules/players/routes.js");
const { closeRedis } = await import("../apps/api/src/lib/redis.js");
const client = await localClient().catch(async error => {
  await closeRedis();
  throw error;
});
try {
  const query = historyQuery("00000000-0000-4000-8000-000000000001", 20).toSQL();
  async function explain(indexed: boolean) {
    const result = await client.query("EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) " + query.sql, query.params);
    const plan = result.rows[0]["QUERY PLAN"][0];
    console.log({
      indexed, executionMs: plan["Execution Time"], sharedHits: plan.Plan["Shared Hit Blocks"],
      sharedReads: plan.Plan["Shared Read Blocks"], rows: plan.Plan["Actual Rows"],
      usesHistoryIndex: JSON.stringify(plan.Plan).includes("player_match_stats_history_idx"),
    });
  }
  await client.query("BEGIN");
  try {
    await client.query("SET LOCAL lock_timeout = '3s'");
    await explain(true);
    await client.query("DROP INDEX player_match_stats_history_idx");
    await explain(false);
  } finally {
    await client.query("ROLLBACK");
  }
  console.log((await client.query("SELECT 'player_match_stats_history_idx'::regclass AS restored")).rows[0]);
} finally {
  await Promise.all([client.end(), closeRedis()]);
}
