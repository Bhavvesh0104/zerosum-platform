CREATE TABLE "player_stats" (
	"player_id" uuid NOT NULL,
	"map_name" varchar(64) NOT NULL,
	"weapon" varchar(16) NOT NULL,
	"games" integer NOT NULL,
	"wins" integer NOT NULL,
	"losses" integer NOT NULL,
	"kills" bigint NOT NULL,
	"deaths" bigint NOT NULL,
	"headshots" bigint NOT NULL,
	CONSTRAINT "player_stats_player_id_map_name_weapon_pk" PRIMARY KEY("player_id","map_name","weapon")
);
--> statement-breakpoint
ALTER TABLE "players" ADD COLUMN "email_2fa_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "player_stats" ADD CONSTRAINT "player_stats_player_id_players_id_fk" FOREIGN KEY ("player_id") REFERENCES "public"."players"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "player_stats_scope_idx" ON "player_stats" USING btree ("map_name","weapon","games");
--> statement-breakpoint
-- Only dimensions recorded before Stage 1 can be reconstructed.
INSERT INTO player_stats (player_id, map_name, weapon, games, wins, losses, kills, deaths, headshots)
SELECT s.player_id, coalesce(m.map_name, ''), '', count(*),
       count(*) FILTER (WHERE m.winner_id = s.player_id),
       count(*) FILTER (WHERE m.winner_id <> s.player_id),
       sum(s.kills), sum(s.deaths), sum(s.headshots)
FROM player_match_stats s JOIN matches m ON m.id = s.match_id
GROUP BY s.player_id, ROLLUP (m.map_name);
