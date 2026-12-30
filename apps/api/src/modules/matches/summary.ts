import { z } from "zod";
import { mapPool, rules, weaponNames } from "../config/ranked.js";

const id = z.uuid().toLowerCase();
const count = z.int32().nonnegative();
const combat = { kills: count.max(100), deaths: count, headshots: count };
const weaponStats = z.strictObject({ weapon: z.enum(weaponNames), ...combat })
  .refine(s => s.headshots <= s.kills && s.kills + s.deaths > 0);
const stats = z.strictObject({
  playerId: id, ...combat, weaponStats: z.array(weaponStats).min(1).max(weaponNames.length).optional(),
}).refine(s => s.headshots <= s.kills, { path: ["headshots"] }).refine(s => {
  const rows = s.weaponStats;
  if (!rows) return true;
  return new Set(rows.map(r => r.weapon)).size === rows.length &&
    (["kills", "deaths", "headshots"] as const).every(k => rows.reduce((n, r) => n + r[k], 0) === s[k]);
}, { path: ["weaponStats"] });

const fields = {
  winnerId: id.nullable(), loserId: id.nullable(),
  result: z.enum(["win", "forfeit", "draw"]),
  winnerScore: count, loserScore: count, mapName: z.enum(mapPool),
  durationSec: count.min(1).max(3600),
  playerStats: z.tuple([stats, stats]),
  aborted: z.boolean(),
};

function plausible(s: z.infer<typeof reportFields> & { mode?: string }) {
  const ids = s.playerStats.map(p => p.playerId);
  if (ids[0] === ids[1] || (s.result !== "forfeit" && s.durationSec < 5)) return false;
  if (s.mode !== "custom") {
    if (s.winnerScore > rules.roundsToWin || s.loserScore >= rules.roundsToWin) return false;
    const timedWin = s.winnerScore === 1 && s.loserScore === 0 && s.durationSec >= 2 * rules.timeLimitSec;
    if (s.result === "win" && s.winnerScore !== rules.roundsToWin && !timedWin) return false;
  }
  if (s.result === "draw") {
    return s.winnerId === null && s.loserId === null && s.winnerScore === s.loserScore;
  }
  return s.winnerId !== null && s.loserId !== null && s.winnerId !== s.loserId
    && ids.includes(s.winnerId) && ids.includes(s.loserId);
}

const reportFields = z.strictObject(fields);
export const reportSchema = reportFields.refine(plausible);
export const dedicatedSchema = reportFields.extend({
  aborted: z.boolean().default(false),
  mode: z.enum(["ranked", "custom"]).optional(),
  metadata: z.record(z.string(), z.json()).optional(),
}).refine(plausible);
export type Summary = z.infer<typeof dedicatedSchema>;
