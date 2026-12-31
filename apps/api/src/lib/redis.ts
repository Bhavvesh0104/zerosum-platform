import { sql } from "drizzle-orm";
import { z } from "zod";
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

// Keep older API instances' registration writes out of the decided-match ladder.
export const leaderboardKey = "leaderboard:global:decided";
export const rankedPlayer = sql`${players.wins} + ${players.losses} > 0`;

const playerId = z.uuid();

export async function getTopRange(offset: number, limit: number) {
  const result = await redis.multi()
    .zrevrange(leaderboardKey, offset, offset + limit - 1, "WITHSCORES")
    .zcard(leaderboardKey).exec();
  if (!result || result.some(([error]) => error)) return null;
  const values = result[0]?.[1];
  const totalPlayers = result[1]?.[1];
  if (!Array.isArray(values) || typeof totalPlayers !== "number" || !totalPlayers) return null;
  const rows = [];
  for (let i = 0; i < values.length; i += 2) {
    const id = values[i];
    const eloRating = Number(values[i + 1]);
    if (typeof id !== "string" || !playerId.safeParse(id).success || !Number.isInteger(eloRating)) return null;
    rows.push({ id, eloRating });
  }
  return { scores: rows, totalPlayers };
}

async function rebuild() {
  const rows = await db.select({ id: players.id, score: players.eloRating }).from(players).where(rankedPlayer);
  // Retire only the legacy cache, even when nobody qualifies yet.
  // Publish together. NX preserves scores written since the database snapshot.
  const batch = redis.multi().unlink("leaderboard:global");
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
