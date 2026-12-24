import { and, desc, eq, gt, inArray, or, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { db } from "../../db/client.js";
import { players as p } from "../../db/schema.js";
import { benchmarkEnabled } from "../../env.js";
import { redis, leaderboardKey, getTopRange, rebuildLeaderboardFromDb } from "../../lib/redis.js";
import { authenticate } from "../auth/tokens.js";

export const summary = { id: p.id, username: p.username, eloRating: p.eloRating, wins: p.wins, losses: p.losses };

export async function rankFor(player: { id: string; eloRating: number }) {
  const rank = await redis.zrevrank(leaderboardKey, player.id).catch(() => null);
  if (rank !== null) return rank + 1;
  void rebuildLeaderboardFromDb();
  return 1 + await db.$count(p, or(gt(p.eloRating, player.eloRating),
    and(eq(p.eloRating, player.eloRating), gt(p.id, player.id))));
}

async function page(offset: number, limit: number) {
  const cached = await getTopRange(offset, limit).catch(() => null);
  if (cached) {
    const { scores, totalPlayers } = cached;
    if (!scores.length) return { items: [], totalPlayers };
    const rows = await db.select(summary).from(p).where(inArray(p.id, scores.map(s => s.id)));
    const byId = new Map(rows.map(row => [row.id, row]));
    if (byId.size === scores.length) {
      const items = scores.map((score, i) => ({ ...byId.get(score.id), ...score, rank: offset + i + 1 }));
      return { items, totalPlayers };
    }
  }
  const result = await db.transaction(async tx => {
    const totalPlayers = await tx.$count(p);
    const rows = await tx.select(summary).from(p)
      .orderBy(sql`${desc(p.eloRating)} nulls last`, sql`${desc(p.id)} nulls last`).offset(offset).limit(limit);
    return { totalPlayers, items: rows.map((row, i) => ({ ...row, rank: offset + i + 1 })) };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
  if (result.totalPlayers) void rebuildLeaderboardFromDb();
  return result;
}

export async function leaderboardRoutes(app: FastifyInstance) {
  const pagination = z.strictObject({
    offset: z.coerce.number().int().min(0).max(2147483647).default(0),
    limit: z.coerce.number().int().min(1).max(100).default(50),
  });
  const options = benchmarkEnabled ? { config: { rateLimit: false as const } } : {};
  if (benchmarkEnabled) {
    app.get("/benchmark/leaderboard", options, async req => {
      const { offset, limit } = pagination.parse(req.query);
      const rank = sql<number>`row_number() over (order by ${p.eloRating} desc, ${p.id} desc)`.mapWith(Number);
      const items = await db.select({ ...summary, rank }).from(p)
        .orderBy(desc(p.eloRating), desc(p.id)).offset(offset).limit(limit);
      return { items, totalPlayers: await db.$count(p) };
    });
  }
  app.get("/leaderboard", options, async (req, reply) => {
    if (req.headers.authorization !== undefined) reply.header("Cache-Control", "no-store");
    const { offset, limit } = pagination.parse(req.query);
    const id = req.headers.authorization === undefined ? undefined : await authenticate(req.headers.authorization);
    const result = await page(offset, limit);
    if (!id) return result;
    const visible = result.items.find(item => item.id === id);
    if (visible) return { ...result, currentPlayer: visible };
    const [player] = await db.select(summary).from(p).where(eq(p.id, id));
    return { ...result, currentPlayer: player && { ...player, rank: await rankFor(player) } };
  });
}
