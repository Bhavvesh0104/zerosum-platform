import { and, desc, eq, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { db } from "../../db/client.js";
import { matches as m, playerMatchStats as s, players as p, playerStats as totals } from "../../db/schema.js";
import { ApiError } from "../../middleware/errors.js";
import { mapPool } from "../config/ranked.js";
import { authenticate } from "../auth/tokens.js";
import { breakdown, globalStats, rankFor, summary } from "../leaderboard/routes.js";

const rating = z.object({
  model: z.literal("bo3-v2"),
  effectiveK: z.number().positive(),
  margin: z.number().positive(),
  expectedA: z.number().min(0).max(1),
  burned: z.int().min(0).max(8),
  source: z.enum(["valkey", "postgres"]),
});

function publicRating(value: unknown, isPlayerA: boolean) {
  const parsed = rating.safeParse(value);
  if (!parsed.success) return undefined;
  const { model, effectiveK, margin, expectedA, burned, source } = parsed.data;
  return {
    model, kEffective: effectiveK, movMultiplier: margin,
    expectedScore: isPlayerA ? expectedA : 1 - expectedA,
    forfeitPenaltyBurned: burned, lookupSource: source,
  };
}

const params = z.strictObject({ id: z.uuid().toLowerCase() });
const cursorSchema = z.strictObject({ playedAt: z.iso.datetime(), matchId: z.uuid() });

function decode(value: string) {
  try {
    return cursorSchema.parse(JSON.parse(Buffer.from(value, "base64url").toString()));
  } catch {
    throw new ApiError(400, "INVALID_CURSOR", "Invalid match cursor");
  }
}

async function profile(id: string, self: boolean) {
  const [player] = await db.select({
    ...summary, createdAt: p.createdAt, ...(self ? { email: p.email, email2faEnabled: p.email2faEnabled } : {}),
  }).from(p).leftJoin(totals, globalStats).where(eq(p.id, id));
  if (!player) throw new ApiError(404, "NOT_FOUND", "Player not found");
  const [rank, rows] = await Promise.all([
    rankFor(player),
    db.select(breakdown).from(totals).where(eq(totals.playerId, id)).orderBy(totals.mapName, totals.weapon),
  ]);
  return {
    ...player, rank,
    byMap: rows.filter(r => r.mapName && !r.weapon).map(row => {
      const { weapon: _weapon, ...stats } = row;
      return stats;
    }),
    byWeapon: rows.filter(r => !r.mapName && r.weapon).map(row => {
      const { mapName: _map, ...stats } = row;
      return stats;
    }),
    byMapWeapon: rows.filter(r => r.mapName && r.weapon),
  };
}

export function historyQuery(id: string, limit: number, after?: z.infer<typeof cursorSchema>, map?: string) {
  return db.select({
    matchId: s.matchId, opponent: { id: p.id, username: p.username },
    ratingData: sql<unknown>`${m.metadata} -> 'eloBreakdown'`,
    // A JS Date would drop the last three digits of PostgreSQL timestamps.
    playedAt: sql<string>`to_char(${s.playedAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
    kills: s.kills, deaths: s.deaths, headshots: s.headshots,
    eloBefore: s.eloBefore, eloAfter: s.eloAfter, eloDelta: s.eloDelta,
    mode: m.mode, result: m.result, winnerId: m.winnerId,
    playerAId: m.playerAId, playerBId: m.playerBId, mapName: m.mapName,
    winnerScore: m.winnerScore, loserScore: m.loserScore, durationSec: m.durationSec,
  }).from(s).innerJoin(m, eq(s.matchId, m.id))
    .innerJoin(p, eq(p.id, sql`case when ${m.playerAId} = ${s.playerId} then ${m.playerBId} else ${m.playerAId} end`))
    .where(and(eq(s.playerId, id), map ? eq(m.mapName, map) : undefined, after
      ? sql`(${s.playedAt}, ${s.matchId}) < (${after.playedAt}::timestamptz, ${after.matchId}::uuid)`
      : undefined))
    .orderBy(sql`${desc(s.playedAt)} nulls last`, sql`${desc(s.matchId)} nulls last`).limit(limit + 1);
}

export async function playerRoutes(app: FastifyInstance) {
  app.get("/players/me", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    return profile(await authenticate(req.headers.authorization), true);
  });
  app.get("/players/:id", async req => profile(params.parse(req.params).id, false));
  app.get("/players/:id/matches", async req => {
    const { id } = params.parse(req.params);
    const { limit, cursor, map } = z.strictObject({
      map: z.enum(mapPool).optional(),
      limit: z.coerce.number().int().min(1).max(100).default(20),
      cursor: z.base64url().min(1).max(512).optional(),
    }).parse(req.query);
    const after = cursor ? decode(cursor) : undefined;
    const items = await historyQuery(id, limit, after, map);
    let nextCursor = null;
    if (items.length > limit) {
      items.pop();
      const last = items.at(-1);
      if (last) nextCursor = Buffer.from(JSON.stringify({
        playedAt: last.playedAt, matchId: last.matchId,
      })).toString("base64url");
    }
    return {
      items: items.map(({ ratingData, ...item }) => ({
        ...item, eloBreakdown: publicRating(ratingData, item.playerAId === id),
      })),
      nextCursor,
    };
  });
}
