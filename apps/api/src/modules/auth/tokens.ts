import { createHash, randomBytes, randomUUID } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import { jwtVerify, SignJWT } from "jose";
import { z } from "zod";
import { db } from "../../db/client.js";
import { players, refreshTokens as tokens } from "../../db/schema.js";
import { env } from "../../env.js";
import { ApiError } from "../../middleware/errors.js";

const key = new TextEncoder().encode(env.JWT_SECRET);
const digest = (raw: string) => createHash("sha256").update(raw).digest("hex");
export const maxAge = env.REFRESH_TTL_DAYS * 86400;
export const identity = { id: players.id, username: players.username, email: players.email, eloRating: players.eloRating };
type Player = Pick<typeof players.$inferSelect, keyof typeof identity>;

export async function authenticate(header?: string) {
  const bearer = /^Bearer (\S+)$/i.exec(header ?? "")?.[1];
  if (bearer) {
    try {
      const { payload } = await jwtVerify(bearer, key, { algorithms: ["HS256"], requiredClaims: ["exp"] });
      if (payload.type === "access") return z.uuid().parse(payload.sub);
    } catch {
      throw new ApiError(401, "UNAUTHORIZED", "Invalid access token");
    }
  }
  throw new ApiError(401, "UNAUTHORIZED", "Access token required");
}

export async function issue(conn: Pick<typeof db, "insert">, player: Player, familyId: string = randomUUID()) {
  const refreshToken = randomBytes(32).toString("base64url");
  const accessToken = await new SignJWT({ type: "access", username: player.username })
    .setProtectedHeader({ alg: "HS256" }).setSubject(player.id).setIssuedAt()
    .setExpirationTime(Math.floor(Date.now() / 1000) + env.JWT_ACCESS_TTL_SEC).sign(key);
  await conn.insert(tokens).values({
    playerId: player.id, familyId, tokenHash: digest(refreshToken),
    expiresAt: new Date(Date.now() + maxAge * 1000),
  });
  return { player, accessToken, refreshToken };
}

export function consume(raw: string, action: "refresh" | "logout") {
  return db.transaction(async tx => {
    // Serialize all family operations on the player, including replays of older tokens.
    const [player] = await tx.select(identity).from(players)
      .innerJoin(tokens, eq(tokens.playerId, players.id))
      .where(eq(tokens.tokenHash, digest(raw))).for("update", { of: players });
    if (!player) return null;

    const [token] = await tx.select().from(tokens).where(eq(tokens.tokenHash, digest(raw)));
    if (!token) return null;
    const now = new Date();
    if (action === "logout" || token.revokedAt) {
      await tx.update(tokens).set({ revokedAt: now })
        .where(and(eq(tokens.familyId, token.familyId), isNull(tokens.revokedAt)));
      // Return normally so revocation commits before the HTTP handler sends 401.
      return null;
    }
    if (token.expiresAt <= now) return null;
    await tx.update(tokens).set({ revokedAt: now }).where(eq(tokens.id, token.id));
    return issue(tx, player, token.familyId);
  });
}
