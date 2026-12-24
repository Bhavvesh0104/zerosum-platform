import { and, desc, eq, gt, inArray, or, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { db } from "../../db/client.js";
import { players as p } from "../../db/schema.js";
import { benchmarkEnabled } from "../../env.js";
import { getPlayerRank, getTopRange, rebuildLeaderboardFromDb } from "../../lib/redis.js";
import { authenticate } from "../auth/tokens.js";

export const summary = { id: p.id, username: p.username, eloRating: p.eloRating, wins: p.wins, losses: p.losses };

export async function rankFor(player: { id: string; eloRating: number }) {
  const rank = await getPlayerRank(player.id).catch(() => null);
  if (rank !== null) return rank;
  void rebuildLeaderboardFromDb();
  return 1 + await db.$count(p, or(gt(p.eloRating, player.eloRating),
    and(eq(p.eloRating, player.eloRating), gt(p.id, player.id))));
}

async function page(offset: number, limit: number) {
  const scores = await getTopRange(offset, limit).catch(() => []);
  if (scores.length) {
    const rows = await db.select(summary).from(p).where(inArray(p.id, scores.map(s => s.id)));
    const byId = new Map(rows.map(row => [row.id, row]));
    if (byId.size === scores.length) {
      return scores.map((score, i) => ({ ...byId.get(score.id), ...score, rank: offset + i + 1 }));
    }
  }
  const rows = await db.select(summary).from(p)
    .orderBy(sql`${desc(p.eloRating)} nulls last`, sql`${desc(p.id)} nulls last`).offset(offset).limit(limit);
  if (offset === 0 || rows.length) void rebuildLeaderboardFromDb();
  return rows.map((row, i) => ({ ...row, rank: offset + i + 1 }));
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
      return { items };
    });
  }
  app.get("/leaderboard", options, async (req, reply) => {
    if (req.headers.authorization !== undefined) reply.header("Cache-Control", "no-store");
    const { offset, limit } = pagination.parse(req.query);
    const id = req.headers.authorization === undefined ? undefined : await authenticate(req.headers.authorization);
    const items = await page(offset, limit);
    if (!id) return { items };
    const visible = items.find(item => item.id === id);
    if (visible) return { items, currentPlayer: visible };
    const [player] = await db.select(summary).from(p).where(eq(p.id, id));
    return { items, currentPlayer: player && { ...player, rank: await rankFor(player) } };
  });
}
