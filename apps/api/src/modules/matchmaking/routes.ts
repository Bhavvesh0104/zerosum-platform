import { randomInt, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { db } from "../../db/client.js";
import { players } from "../../db/schema.js";
import { env } from "../../env.js";
import { redis } from "../../lib/redis.js";
import { ApiError } from "../../middleware/errors.js";
import { authenticate } from "../auth/tokens.js";
import { mapPool, rules } from "../config/ranked.js";
import { queueScript, sessionScript } from "./scripts.js";

type Participant = { id: string; username: string; eloRating: number };
type Ticket = {
  matchId: string; host_id: string; client_id: string; host: Participant; client: Participant;
  mapName: string; rules: typeof rules; status: string; eosJoinCode?: string;
};

async function queue(id: string, action: "join" | "poll" | "leave") {
  const [player] = action === "join" ? await db.select({
    username: players.username, elo: players.eloRating,
  }).from(players).where(eq(players.id, id)) : [];
  if (action === "join" && !player) throw new ApiError(404, "NOT_FOUND", "Player not found");
  const raw = await redis.eval(queueScript, 2, "queue:ranked", "queue:ranked:meta",
    id, action, randomUUID(), env.QUEUE_HEARTBEAT_TTL_MS, player?.username ?? "", player?.elo ?? 0,
    mapPool[randomInt(mapPool.length)]!, JSON.stringify(rules));
  const state: Ticket | { status: "idle" | "queued"; waitSec: number } = JSON.parse(String(raw));
  if (!("matchId" in state)) return state;
  const host = state.host_id === id;
  const ready = state.status === "ready";
  return {
    status: ready ? "ready" : host ? "matched_host" : "matched_client",
    matchId: state.matchId, opponent: host ? state.client : state.host,
    mapName: state.mapName, rules: state.rules, eosJoinCode: ready ? state.eosJoinCode : undefined,
  };
}

export async function rankedRoutes(app: FastifyInstance) {
  app.addHook("onRequest", async (_req, reply) => { reply.header("Cache-Control", "no-store"); });
  app.post("/queue", async req => queue(await authenticate(req.headers.authorization), "join"));
  app.get("/status", async req => queue(await authenticate(req.headers.authorization), "poll"));
  app.delete("/queue", async (req, reply) => {
    await queue(await authenticate(req.headers.authorization), "leave");
    return reply.code(204).send();
  });
  app.post("/session", async req => {
    const id = await authenticate(req.headers.authorization);
    const { matchId, eosJoinCode } = z.strictObject({
      matchId: z.uuid().toLowerCase(), eosJoinCode: z.string().regex(/^[A-Z0-9]{6}$/),
    }).parse(req.body);
    const code = await redis.eval(sessionScript, 1, "match:ticket:" + matchId, id, eosJoinCode);
    if (code === 404) throw new ApiError(404, "NOT_FOUND", "Unknown ticket");
    if (code === 403) throw new ApiError(403, "FORBIDDEN", "Only the host may publish a session");
    if (code !== 200) throw new ApiError(409, "CONFLICT", "Ticket closed");
    return { status: "ready", matchId, eosJoinCode };
  });
}
