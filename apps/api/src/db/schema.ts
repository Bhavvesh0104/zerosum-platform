import { sql } from "drizzle-orm";
import { bigint, boolean, check, index, integer, jsonb, pgTable, primaryKey, text, timestamp, uuid, varchar } from "drizzle-orm/pg-core";

const time = (name: string) => timestamp(name, { withTimezone: true });
const id = () => uuid("id").defaultRandom().primaryKey();

export const players = pgTable("players", {
  id: id(),
  username: varchar("username", { length: 32 }).notNull().unique(),
  email: varchar("email", { length: 255 }).notNull().unique(),
  passwordHash: text("password_hash").notNull(),
  email2faEnabled: boolean("email_2fa_enabled").notNull().default(false),
  eosPuid: varchar("eos_puid", { length: 64 }).unique(),
  eloRating: integer("elo_rating").notNull().default(1000),
  wins: integer("wins").notNull().default(0),
  losses: integer("losses").notNull().default(0),
  createdAt: time("created_at").notNull().defaultNow(),
}, t => [index("players_elo_rank_idx").on(t.eloRating.desc(), t.id.desc())]);

// Empty dimensions denote totals. At most (3 + 1) * (4 + 1) rows per player.
export const playerStats = pgTable("player_stats", {
  playerId: uuid("player_id").notNull().references(() => players.id, { onDelete: "cascade" }),
  mapName: varchar("map_name", { length: 64 }).notNull(),
  weapon: varchar("weapon", { length: 16 }).notNull(),
  games: integer("games").notNull(),
  wins: integer("wins").notNull(),
  losses: integer("losses").notNull(),
  kills: bigint("kills", { mode: "number" }).notNull(),
  deaths: bigint("deaths", { mode: "number" }).notNull(),
  headshots: bigint("headshots", { mode: "number" }).notNull(),
}, t => [
  primaryKey({ columns: [t.playerId, t.mapName, t.weapon] }),
  index("player_stats_scope_idx").on(t.mapName, t.weapon, t.games),
]);

export const refreshTokens = pgTable("refresh_tokens", {
  id: id(),
  playerId: uuid("player_id").notNull().references(() => players.id, { onDelete: "cascade" }),
  tokenHash: text("token_hash").unique().notNull(),
  familyId: uuid("family_id").notNull(),
  expiresAt: time("expires_at").notNull(),
  revokedAt: time("revoked_at"),
  createdAt: time("created_at").notNull().defaultNow(),
}, t => [
  index("refresh_tokens_family_idx").on(t.familyId),
  index("refresh_tokens_player_idx").on(t.playerId),
]);

export const matches = pgTable("matches", {
  id: id(),
  idempotencyKey: varchar("idempotency_key", { length: 128 }).unique().notNull(),
  mode: varchar("mode", { length: 16 }).notNull().default("ranked"),
  result: varchar("result", { length: 16 }).notNull().default("win"),
  playerAId: uuid("player_a_id").notNull().references(() => players.id),
  playerBId: uuid("player_b_id").notNull().references(() => players.id),
  winnerId: uuid("winner_id").references(() => players.id),
  winnerScore: integer("winner_score").notNull(),
  loserScore: integer("loser_score").notNull(),
  mapName: varchar("map_name", { length: 64 }).notNull(),
  durationSec: integer("duration_sec").notNull(),
  metadata: jsonb("metadata").notNull().default({}),
  playedAt: time("played_at").notNull().defaultNow(),
}, t => [
  check("match_mode", sql`${t.mode} in ('ranked', 'custom')`),
  check("match_result", sql`${t.result} in ('win', 'draw', 'forfeit')`),
  check("distinct_players", sql`${t.playerAId} <> ${t.playerBId}`),
  check("valid_winner", sql`(${t.result} = 'draw' and ${t.winnerId} is null)
    or (${t.result} <> 'draw' and ${t.winnerId} is not null and ${t.winnerId} in (${t.playerAId}, ${t.playerBId}))`),
]);

export const playerMatchStats = pgTable("player_match_stats", {
  matchId: uuid("match_id").notNull().references(() => matches.id, { onDelete: "cascade" }),
  playerId: uuid("player_id").notNull().references(() => players.id, { onDelete: "cascade" }),
  kills: integer("kills").notNull(),
  deaths: integer("deaths").notNull(),
  headshots: integer("headshots").notNull(),
  eloBefore: integer("elo_before").notNull(),
  eloAfter: integer("elo_after").notNull(),
  eloDelta: integer("elo_delta").notNull(),
  playedAt: time("played_at").notNull().defaultNow(),
}, t => [
  primaryKey({ columns: [t.matchId, t.playerId] }),
  index("player_match_stats_history_idx").on(t.playerId, t.playedAt.desc(), t.matchId.desc()),
]);
