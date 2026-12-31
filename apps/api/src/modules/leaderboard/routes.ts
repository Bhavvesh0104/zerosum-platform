import { and, desc, eq, gt, gte, inArray, or, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { db } from "../../db/client.js";
import { players as p, playerStats as s } from "../../db/schema.js";
import { benchmarkEnabled } from "../../env.js";
import { ensureRatings, redis, rankedPlayer, leaderboardKey, getTopRange, rebuildLeaderboardFromDb } from "../../lib/redis.js";
import { authenticate } from "../auth/tokens.js";
import { mapPool, weaponNames } from "../config/ranked.js";

const kd = sql<number>`coalesce(${s.kills}, 0)::float8 / greatest(${s.deaths}, 1)`;
const winRate = (t: typeof p | typeof s) =>
  sql<number>`coalesce(${t.wins}::float8 / nullif(${t.wins} + ${t.losses}, 0), 0)`;
const base = { id: p.id, username: p.username, eloRating: p.eloRating };
const combat = {
  kills: sql<number>`coalesce(${s.kills}, 0)`.mapWith(Number),
  headshots: sql<number>`coalesce(${s.headshots}, 0)`.mapWith(Number),
};
export const summary = { ...base, ...combat, wins: p.wins, losses: p.losses, kd, winRate: winRate(p) };
export const globalStats = and(eq(s.playerId, p.id), eq(s.mapName, ""), eq(s.weapon, ""));
export const breakdown = {
  mapName: s.mapName, weapon: s.weapon, games: s.games, wins: s.wins, losses: s.losses,
  kills: s.kills, deaths: s.deaths, headshots: s.headshots, kd, winRate: winRate(s),
};

export async function rankFor(player: { id: string; eloRating: number; wins: number; losses: number }) {
  if (player.wins + player.losses <= 0) return null;
  const rank = await ensureRatings() ? await redis.zrevrank(leaderboardKey, player.id).catch(() => null) : null;
  if (rank !== null) return rank + 1;
  void rebuildLeaderboardFromDb();
  return 1 + await db.$count(p, and(rankedPlayer, or(gt(p.eloRating, player.eloRating),
    and(eq(p.eloRating, player.eloRating), gt(p.id, player.id)))));
}

async function page(offset: number, limit: number) {
  const cached = await getTopRange(offset, limit).catch(() => null);
  if (cached) {
    const { scores, totalPlayers } = cached;
    if (!scores.length) return { items: [], totalPlayers };
    const rows = await db.select(summary).from(p).leftJoin(s, globalStats)
      .where(and(rankedPlayer, inArray(p.id, scores.map(score => score.id))));
    const byId = new Map(rows.map(row => [row.id, row]));
    if (byId.size === scores.length) {
      const items = scores.map((score, i) => ({ ...byId.get(score.id), ...score, rank: offset + i + 1 }));
      return { items, totalPlayers };
    }
  }
  const result = await db.transaction(async tx => {
    const totalPlayers = await tx.$count(p, rankedPlayer);
    const rows = await tx.select(summary).from(p).leftJoin(s, globalStats).where(rankedPlayer)
      .orderBy(sql`${desc(p.eloRating)} nulls last`, sql`${desc(p.id)} nulls last`).offset(offset).limit(limit);
    return { totalPlayers, items: rows.map((row, i) => ({ ...row, rank: offset + i + 1 })) };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
  if (result.totalPlayers) void rebuildLeaderboardFromDb();
  return result;
}

const pagination = z.strictObject({
  offset: z.coerce.number().int().min(0).max(2147483647).default(0),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
const query = pagination.extend({
  search: z.string().trim().min(1).max(32).optional(),
  sort: z.enum(["elo", "kd", "winRate"]).default("elo"),
  map: z.enum(mapPool).optional(),
  weapon: z.enum(weaponNames).optional(),
});

// Rank before filtering names so a single search result keeps its ladder position.
async function searchPlayers({ sort, map, weapon, limit, offset, search }: z.infer<typeof query>, id?: string) {
  const scoped = !!(map || weapon || sort !== "elo");
  const metric = { elo: p.eloRating, kd, winRate: breakdown.winRate }[sort];
  const scope = and(eq(s.playerId, p.id), eq(s.mapName, map ?? ""), eq(s.weapon, weapon ?? ""));
  const fields = scoped ? { ...summary, games: s.games, wins: s.wins, losses: s.losses, winRate: breakdown.winRate } : summary;
  return db.transaction(async tx => {
    const ranked = tx.select({
      id: p.id, username: p.username,
      rank: sql<number>`row_number() over (order by ${metric} desc, ${p.id} desc)`.mapWith(Number).as("position"),
    }).from(p).leftJoin(s, scope).where(scoped ? qualification(sort) : rankedPlayer).as("ranked");
    const matches = sql`strpos(lower(${ranked.username}), lower(${search})) > 0`;
    const totalPlayers = await tx.$count(ranked, matches);
    const rows = () => tx.select({ ...fields, rank: ranked.rank }).from(ranked)
      .innerJoin(p, eq(p.id, ranked.id)).leftJoin(s, scope);
    const items = await rows().where(matches).orderBy(ranked.rank).limit(limit).offset(offset);
    if (!id) return { items, totalPlayers };
    const currentPlayer = items.find(row => row.id === id) ?? (await rows().where(eq(ranked.id, id)))[0] ?? null;
    if (!scoped && !currentPlayer) {
      const [player] = await tx.select(summary).from(p).leftJoin(s, globalStats).where(eq(p.id, id));
      return { items, totalPlayers, currentPlayer: player && { ...player, rank: null } };
    }
    return { items, totalPlayers, currentPlayer };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}

function qualification(sort: string) {
  return and(gte(s.games, 5), sort === "winRate" ? sql`${s.wins} + ${s.losses} >= 5` : undefined);
}

async function standings({ sort, map, weapon, offset, limit }: z.infer<typeof query>, id?: string) {
  const scope = and(eq(s.mapName, map ?? ""), eq(s.weapon, weapon ?? ""), qualification(sort));
  const metric = { elo: p.eloRating, kd, winRate: breakdown.winRate }[sort];
  const fields = { ...base, ...combat, games: s.games, wins: s.wins, losses: s.losses, kd, winRate: breakdown.winRate };
  return db.transaction(async tx => {
    const totalPlayers = await tx.$count(s, scope);
    const rows = await tx.select(fields).from(s).innerJoin(p, eq(p.id, s.playerId))
      .where(scope).orderBy(desc(metric), desc(p.id)).limit(limit).offset(offset);
    const items = rows.map((row, i) => ({ ...row, rank: offset + i + 1 }));
    const visible = items.find(row => row.id === id);
    if (!id || visible) return { totalPlayers, items, currentPlayer: visible };
    const [player] = await tx.select(fields).from(s).innerJoin(p, eq(p.id, s.playerId))
      .where(and(scope, eq(s.playerId, id)));
    if (!player) return { totalPlayers, items, currentPlayer: null };
    const score = sort === "elo" ? player.eloRating : player[sort];
    const [ahead] = await tx.select({ n: sql<number>`count(*)::int` }).from(s).innerJoin(p, eq(p.id, s.playerId))
      .where(and(scope, sql`(${metric}, ${p.id}) > (${score}, ${id})`));
    return { totalPlayers, items, currentPlayer: { ...player, rank: ahead!.n + 1 } };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}

export async function leaderboardRoutes(app: FastifyInstance) {
  const options = benchmarkEnabled ? { config: { rateLimit: false as const } } : {};
  if (benchmarkEnabled) {
    app.get("/benchmark/leaderboard", options, async req => {
      const { offset, limit } = pagination.parse(req.query);
      const rank = sql<number>`row_number() over (order by ${p.eloRating} desc, ${p.id} desc)`.mapWith(Number);
      const items = await db.select({ ...summary, rank }).from(p).leftJoin(s, globalStats).where(rankedPlayer)
        .orderBy(desc(p.eloRating), desc(p.id)).offset(offset).limit(limit);
      return { items, totalPlayers: await db.$count(p, rankedPlayer) };
    });
  }
  app.get("/leaderboard", options, async (req, reply) => {
    if (req.headers.authorization !== undefined) reply.header("Cache-Control", "no-store");
    const params = query.parse(req.query);
    const id = req.headers.authorization === undefined ? undefined : await authenticate(req.headers.authorization);
    if (params.search) return searchPlayers(params, id);
    if (params.map || params.weapon || params.sort !== "elo") return standings(params, id);
    const result = await page(params.offset, params.limit);
    if (!id) return result;
    const visible = result.items.find(item => item.id === id);
    if (visible) return { ...result, currentPlayer: visible };
    const [player] = await db.select(summary).from(p).leftJoin(s, globalStats).where(eq(p.id, id));
    return { ...result, currentPlayer: player && { ...player, rank: await rankFor(player) } };
  });
}
