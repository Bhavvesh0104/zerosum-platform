import { asc, eq, inArray, sql } from "drizzle-orm";
import type { FastifyBaseLogger } from "fastify";
import { db } from "../../db/client.js";
import { matches, playerMatchStats, players, playerStats } from "../../db/schema.js";
import { leaderboardKey, markMissedRatings, rebuildLeaderboardFromDb, redis } from "../../lib/redis.js";
import { ApiError } from "../../middleware/errors.js";
import { rateMatch } from "./elo.js";
import { cachedPositions, sqlPositions } from "./ladder.js";
import type { Summary } from "./summary.js";

export async function findMatch(key: string, conn: Pick<typeof db, "select"> = db) {
  const [row] = await conn.select().from(matches).where(eq(matches.idempotencyKey, key));
  return row;
}

function duplicate(error: unknown) {
  const cause = error instanceof Error && error.cause ? error.cause : error;
  return cause instanceof Error && "code" in cause && cause.code === "23505"
    && "constraint" in cause && cause.constraint === "matches_idempotency_key_unique";
}

function totals(s: Summary) {
  return s.playerStats.flatMap(({ playerId, kills, deaths, headshots, weaponStats }) => {
    const rows = [{ weapon: "", kills, deaths, headshots }, ...(weaponStats ?? [])];
    return rows.flatMap(row => ["", s.mapName].map(mapName => ({
      ...row, playerId, mapName, games: 1,
      wins: Number(s.winnerId === playerId), losses: Number(s.loserId === playerId),
    })));
  });
}

export async function commitMatchResult(key: string, s: Summary, log: FastifyBaseLogger) {
  const outcome = await db.transaction(async tx => {
    const previous = await findMatch(key, tx);
    if (previous) return { created: false, match: previous } as const;

    const ids = s.playerStats.map(p => p.playerId);
    const cached = await cachedPositions(s.playerStats[0].playerId, s.playerStats[1].playerId);
    const [first, second] = await tx.select({
      id: players.id, elo: players.eloRating, wins: players.wins, losses: players.losses,
    }).from(players).where(inArray(players.id, ids)).orderBy(asc(players.id)).for("update");
    if (!first || !second) throw new ApiError(404, "NOT_FOUND", "Unknown player");
    const [a, b] = first.id === ids[0] ? [first, second] : [second, first];
    const hit = cached && a.wins + a.losses > 0 && b.wins + b.losses > 0 && cached.eloA === a.elo && cached.eloB === b.elo;
    const positions = hit ? cached : await sqlPositions(tx, a, b);
    const matchType = s.result !== "win" ? s.result : s.mode === "custom" ? "custom"
      : s.winnerScore - s.loserScore === 1 ? "decider" : "sweep";
    const rating = rateMatch(
      { elo: a.elo, rank: positions.rankA, kills: s.playerStats[0].kills },
      { elo: b.elo, rank: positions.rankB, kills: s.playerStats[1].kills },
      positions.size, matchType, s.winnerId === null ? null : s.winnerId === a.id ? "a" : "b",
    );
    const eloBreakdown = { ...rating.breakdown, source: hit ? "valkey" : "postgres" };
    const playedAt = new Date();
    const [match] = await tx.insert(matches).values({
      idempotencyKey: key, playerAId: s.playerStats[0].playerId, playerBId: s.playerStats[1].playerId,
      winnerId: s.winnerId, result: s.result, mode: s.mode,
      winnerScore: s.winnerScore, loserScore: s.loserScore, mapName: s.mapName,
      durationSec: s.durationSec, metadata: { ...s.metadata, aborted: s.aborted, eloBreakdown }, playedAt,
    }).returning();
    if (!match) throw new Error("Missing inserted match");

    const changes = [a, b].map(player => {
      const eloAfter = player.elo + (player === a ? rating.deltaA : rating.deltaB);
      const combat = s.playerStats[0].playerId === player.id ? s.playerStats[0] : s.playerStats[1];
      return {
        playerId: player.id, kills: combat.kills, deaths: combat.deaths, headshots: combat.headshots,
        matchId: match.id, playedAt, eloBefore: player.elo, eloAfter,
        eloDelta: eloAfter - player.elo,
      };
    });
    await tx.insert(playerMatchStats).values(changes);
    await tx.insert(playerStats).values(totals(s)).onConflictDoUpdate({
      target: [playerStats.playerId, playerStats.mapName, playerStats.weapon],
      set: {
        games: sql`${playerStats.games} + 1`,
        wins: sql`${playerStats.wins} + excluded.wins`,
        losses: sql`${playerStats.losses} + excluded.losses`,
        kills: sql`${playerStats.kills} + excluded.kills`,
        deaths: sql`${playerStats.deaths} + excluded.deaths`,
        headshots: sql`${playerStats.headshots} + excluded.headshots`,
      },
    });
    const entries: (string | number)[] = [];
    for (const change of changes) {
      const player = change.playerId === a.id ? a : b;
      const wins = player.wins + Number(s.winnerId === player.id);
      const losses = player.losses + Number(s.loserId === player.id);
      await tx.update(players).set({ eloRating: change.eloAfter, wins, losses }).where(eq(players.id, player.id));
      if (wins + losses > 0) entries.push(change.eloAfter, player.id);
    }
    return { created: true, match, entries, population: positions.size } as const;
  }).catch(async (error: unknown) => {
    // A failed statement aborts the transaction. Read the winner only after rollback.
    if (duplicate(error)) {
      const previous = await findMatch(key);
      if (previous) return { created: false, match: previous } as const;
    }
    throw error;
  });

  if (outcome.created && outcome.entries.length) {
    try {
      const result = await redis.multi().zadd(leaderboardKey, ...outcome.entries).zcard(leaderboardKey).exec();
      if (!result || result.some(([error]) => error)) throw new Error("Rank update failed");
      // A first match can also be the first write after cache eviction.
      if (Number(result[1]?.[1]) - Number(result[0]?.[1]) < outcome.population) void rebuildLeaderboardFromDb();
    } catch {
      markMissedRatings(s.playerStats.map(player => player.playerId));
      log.warn({ matchId: outcome.match.id }, "Committed match but leaderboard update failed");
    }
  }
  return { created: outcome.created, match: outcome.match };
}
