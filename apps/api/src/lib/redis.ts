import { Redis } from "ioredis";
import { db } from "../db/client.js";
import { players } from "../db/schema.js";
import { env } from "../env.js";

export const redis = new Redis(env.REDIS_URL, {
  maxRetriesPerRequest: 1,
  commandTimeout: 2000,
  connectTimeout: 3000,
});
redis.on("error", () => console.warn("Redis connection failed"));

export const leaderboardKey = "leaderboard:global";

export async function upsertPlayerRank(id: string, rating: number) {
  await redis.zadd(leaderboardKey, rating, id);
}

export async function getPlayerRank(id: string) {
  const rank = await redis.zrevrank(leaderboardKey, id);
  return rank === null ? null : rank + 1;
}

export async function getTopRange(offset: number, limit: number) {
  const values = await redis.zrevrange(leaderboardKey, offset, offset + limit - 1, "WITHSCORES");
  const rows = [];
  for (let i = 0; i < values.length; i += 2) {
    const id = values[i];
    if (id) rows.push({ id, eloRating: Number(values[i + 1]) });
  }
  return rows;
}

async function rebuild() {
  const rows = await db.select({ id: players.id, score: players.eloRating }).from(players);
  if (!rows.length) return;
  // Publish together. NX preserves scores written since the database snapshot.
  const batch = redis.multi();
  for (let i = 0; i < rows.length; i += 1000) {
    const entries = rows.slice(i, i + 1000).flatMap(row => [row.score, row.id]);
    batch.zadd(leaderboardKey, "NX", ...entries);
  }
  const results = await batch.exec();
  if (!results || results.some(([error]) => error)) throw new Error("Leaderboard rebuild failed");
}

let pending: Promise<void> | undefined;
export function rebuildLeaderboardFromDb() {
  pending ??= rebuild().catch(() => {
    console.warn("Leaderboard rebuild unavailable");
  }).finally(() => { pending = undefined; });
  return pending;
}

export async function closeRedis() {
  await pending;
  await redis.quit().catch(() => redis.disconnect());
}
