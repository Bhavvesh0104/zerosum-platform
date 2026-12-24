DROP INDEX "players_elo_rank_idx";--> statement-breakpoint
CREATE INDEX "players_elo_rank_idx" ON "players" USING btree ("elo_rating" DESC NULLS LAST,"id" DESC NULLS LAST);