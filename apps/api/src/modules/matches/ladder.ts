import { sql } from "drizzle-orm";
import type { db } from "../../db/client.js";
import { leaderboardKey, redis } from "../../lib/redis.js";

type Entry = { id: string; elo: number };
type Positions = { size: number; rankA: number; rankB: number };

export async function cachedPositions(a: string, b: string) {
  // Pipeline one MULTI/EXEC so both ranks and the population share a snapshot.
  const rows = await redis.multi()
    .zrevrank(leaderboardKey, a).zrevrank(leaderboardKey, b).zcard(leaderboardKey)
    .zscore(leaderboardKey, a).zscore(leaderboardKey, b).exec().catch(() => null);
  if (!rows || rows.some(([err, value]) => err || value === null)) return;
  const [first, second, size, eloA, eloB] = rows.map(([, value]) => Number(value));
  if (first === undefined || second === undefined || !size) return;
  return { rankA: first + 1, rankB: second + 1, size, eloA, eloB };
}

export async function sqlPositions(tx: Pick<typeof db, "execute">, a: Entry, b: Entry) {
  const rank = (p: Entry) => sql`(select count(*)::int + 1 from players
    where (elo_rating, id) > (${p.elo}, ${p.id}::uuid))`;
  const result = await tx.execute<Positions>(sql`select (select count(*)::int from players) as size,
    ${rank(a)} as "rankA", ${rank(b)} as "rankB"`);
  return result.rows[0]!;
}
