import { checkLocal, copyRows, disabledPassword, localClient } from "../apps/api/tools/local.js";
import { rateMatch } from "../apps/api/src/modules/matches/elo.js";
import { mapPool } from "../apps/api/src/modules/config/ranked.js";

function uuid(n: number) {
  return "00000000-0000-4000-8000-" + n.toString(16).padStart(12, "0");
}

// Fixed UUIDs, UTC times and pairings let us regenerate the stats stream
// independently without retaining a quarter million matches in memory.
function* chunks(rows: Iterable<ReadonlyArray<number | string>>) {
  let buffer = "";
  for (const row of rows) {
    buffer += row.join("\t") + "\n";
    if (buffer.length >= 65536) {
      yield buffer;
      buffer = "";
    }
  }
  if (buffer) yield buffer;
}

export async function seed(benchmark: boolean) {
  if (benchmark && process.env.ALLOW_BENCHMARK_SEED !== "true") {
    throw new Error("Set ALLOW_BENCHMARK_SEED=true for the isolated local benchmark");
  }
  checkLocal(benchmark);
  const size = benchmark ? 50000 : 50;
  const games = benchmark ? 250000 : 200;
  const password = await disabledPassword();
  const roster = Array.from({ length: size }, (_, i) => ({
    id: uuid(i + 1), name: "Duelist_" + (i + 1), elo: 800 + ((i * 7919) % 401), wins: 0, losses: 0,
  }));

  function* schedule() {
    for (let i = 0; i < games; i++) {
      const a = i % size;
      const b = (a + 1 + Math.floor(i / size) * 7) % size;
      const flip = ((i * 48271) % 101) < 50;
      yield {
        id: uuid(size + i + 1), time: new Date(Date.UTC(2025, 0, 1) + i * 60000).toISOString(),
        winner: roster[flip ? a : b]!, loser: roster[flip ? b : a]!, map: mapPool[i % 3]!, score: i % 2,
      };
    }
  }

  function* players() {
    for (const p of roster) yield [p.id, p.name, p.name.toLowerCase() + "@example.invalid", password, p.elo];
  }
  function* matches() {
    for (const g of schedule()) {
      yield [g.id, g.id, g.winner.id, g.loser.id, g.winner.id, 2, g.score, g.map, 360 + g.score * 180, g.time];
    }
  }
  function* stats() {
    for (const { winner, loser, id, time, score } of schedule()) {
      const kills = 10 + score * 2;
      const deaths = 5 + score * 5;
      // Synthetic histories use calibration K without a live ranked population.
      const { deltaA: delta } = rateMatch(
        { elo: winner.elo, rank: 1, kills }, { elo: loser.elo, rank: 2, kills: deaths },
        2, score === 1 ? "decider" : "sweep", "a");
      yield [id, winner.id, kills, deaths, 4, winner.elo, winner.elo + delta, delta, time];
      yield [id, loser.id, deaths, kills, 2, loser.elo, loser.elo - delta, -delta, time];
      winner.elo += delta;
      winner.wins++;
      loser.elo -= delta;
      loser.losses++;
    }
  }

  const client = await localClient();
  try {
    await client.query("BEGIN");
    if (benchmark) {
      await client.query("TRUNCATE player_stats, player_match_stats, matches, refresh_tokens, players");
    } else {
      const existing = await client.query("SELECT 1 FROM players LIMIT 1");
      if (existing.rowCount) throw new Error("Dev seed requires an empty local database");
    }
    await copyRows(client, "players(id,username,email,password_hash,elo_rating)", chunks(players()));
    await copyRows(client, "matches(id,idempotency_key,player_a_id,player_b_id,winner_id,winner_score,loser_score,map_name,duration_sec,played_at)", chunks(matches()));
    await copyRows(client, "player_match_stats(match_id,player_id,kills,deaths,headshots,elo_before,elo_after,elo_delta,played_at)", chunks(stats()));
    await client.query("CREATE TEMP TABLE standings (id uuid PRIMARY KEY, elo int, wins int, losses int) ON COMMIT DROP");
    await copyRows(client, "standings", chunks(roster.map(p => [p.id, p.elo, p.wins, p.losses])));
    await client.query("UPDATE players p SET elo_rating=s.elo,wins=s.wins,losses=s.losses FROM standings s WHERE p.id=s.id");
    await client.query(`
      INSERT INTO player_stats (player_id, map_name, weapon, games, wins, losses, kills, deaths, headshots)
      SELECT s.player_id, coalesce(m.map_name, ''), '', count(*),
             count(*) FILTER (WHERE m.winner_id = s.player_id),
             count(*) FILTER (WHERE m.winner_id <> s.player_id),
             sum(s.kills), sum(s.deaths), sum(s.headshots)
      FROM player_match_stats s JOIN matches m ON m.id = s.match_id
      GROUP BY s.player_id, ROLLUP (m.map_name);`);
    await client.query("COMMIT");
    await client.query("ANALYZE players, matches, player_match_stats");
    console.log((await client.query(`SELECT (SELECT count(*) FROM players) AS players,
      (SELECT count(*) FROM matches) AS matches, (SELECT count(*) FROM player_match_stats) AS stats`)).rows[0]);
  } finally {
    await client.end();
  }

  const { redis, closeRedis, leaderboardKey } = await import("../apps/api/src/lib/redis.js");
  try {
    const batch = redis.pipeline();
    const staging = leaderboardKey + ":seed";
    batch.del(staging);
    for (let i = 0; i < size; i += 1000) {
      batch.zadd(staging, ...roster.slice(i, i + 1000).flatMap(p => [p.elo, p.id]));
    }
    const results = await batch.exec();
    if (!results || results.some(([error]) => error) || await redis.zcard(staging) !== size) {
      throw new Error("Leaderboard staging failed");
    }
    await redis.rename(staging, leaderboardKey);
    console.log(leaderboardKey, await redis.zcard(leaderboardKey));
  } finally {
    await closeRedis();
  }
}
