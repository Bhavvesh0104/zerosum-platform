import { useState } from "react";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { Link, useParams } from "react-router-dom";
import { get, type HistoryPage, type Match, type Profile, type Split } from "./api";
import { Failure, Filter, Loading, mapLabel, percent, rankLabel, useConfig, weaponLabel } from "./Leaderboard";
import { ArrowLeft, ChevronDown } from "./Icons";

function elapsed(time: string) {
  const minutes = Math.max(0, Math.floor((Date.now() - Date.parse(time)) / 60000));
  if (!minutes) return "Just now";
  if (minutes < 60) return minutes + "m ago";
  if (minutes < 1440) return Math.floor(minutes / 60) + "h ago";
  return Math.floor(minutes / 1440) + "d ago";
}

function Game({ match: m, id }: { match: Match; id: string }) {
  const won = m.winnerId === id;
  const [open, setOpen] = useState(false);
  const result = m.result === "draw" ? "draw" : won ? "win" : "loss";
  const breakdown = m.eloBreakdown;
  const scores = [m.winnerScore, m.loserScore];
  const delta = (m.eloDelta > 0 ? "+" : "") + m.eloDelta + " PTS";

  return <li className={result}>
    <div className="game">
      <b>{result === "win" ? "Win" : result === "loss" ? "Loss" : "Draw"}{m.result === "forfeit" && " (FF)"}</b>
      <strong>{mapLabel(m.mapName)}</strong>
      <span>{(won ? scores : scores.reverse()).join("-")}</span>
      <Link title={m.opponent.username} to={"/players/" + m.opponent.id}>vs {m.opponent.username}</Link>
      <span>{m.kills}K / {m.deaths}D ({percent(m.headshots, m.kills).replace(".0%", "%")} HS)</span>
      {m.mode === "custom" ? <b className="custom">Custom</b> :
        <button aria-expanded={open} title="Rating details" onClick={() => setOpen(!open)}>
          {delta} <ChevronDown />
        </button>}
      <time dateTime={m.playedAt} title={new Date(m.playedAt).toLocaleString()}>{elapsed(m.playedAt)}</time>
    </div>
    {open && <div className="details">
      <span>{m.eloBefore} PTS to {m.eloAfter} PTS</span>
      {breakdown && <>
        <span>Effective K: {breakdown.kEffective.toFixed(2)}</span>
        <span>Margin multiplier: {breakdown.movMultiplier.toFixed(3)}</span>
        <span>Expected score: {percent(breakdown.expectedScore, 1)}</span>
        <span>Forfeit penalty: {breakdown.forfeitPenaltyBurned} PTS</span>
        <span>Source: {breakdown.lookupSource}</span>
      </>}
      <span>Duration: {Math.floor(m.durationSec / 60)}:{String(m.durationSec % 60).padStart(2, "0")}</span>
    </div>}
  </li>;
}

function Breakdown({ rows, weapon = false }: { rows: Split[]; weapon?: boolean }) {
  if (!rows.length) return <p className="empty">No {weapon ? "weapon" : "map"} stats recorded.</p>;
  return <div className="overflow-x-auto"><table>
    <thead><tr><th>{weapon ? "Weapon" : "Map"}</th><th>Games</th><th>W-L</th><th>Win %</th><th>K/D</th><th>HS Kills %</th></tr></thead>
    <tbody>{rows.map(row => <tr key={row.weapon || row.mapName}>
      <th scope="row">{row.weapon ? weaponLabel(row.weapon) : mapLabel(row.mapName ?? "")}</th>
      <td>{row.games}</td><td>{row.wins}-{row.losses}</td><td>{percent(row.winRate, 1)}</td>
      <td>{row.kd.toFixed(2)}</td><td>{percent(row.headshots, row.kills)}</td>
    </tr>)}</tbody>
  </table></div>;
}

export default function PlayerProfile() {
  const id = useParams().id?.toLowerCase() ?? "";
  const [map, setMap] = useState("");
  const config = useConfig();
  const valid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id);
  const path = "/players/" + id;
  const profile = useQuery({
    queryKey: ["ranked", "profile", id], enabled: valid,
    queryFn: ({ signal }) => get<Profile>(path, signal),
  });
  const history = useInfiniteQuery({
    queryKey: ["ranked", "history", id, map], enabled: valid,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) => get<HistoryPage>(path + "/matches?limit=20" +
      (map ? "&map=" + encodeURIComponent(map) : "") +
      (pageParam ? "&cursor=" + encodeURIComponent(pageParam) : ""), signal),
    getNextPageParam: last => last.nextCursor,
  });
  if (!valid) return <Link to="/leaderboard">Invalid player ID / Back to leaderboard</Link>;
  if (profile.error) return <Failure error={profile.error} retry={profile.refetch} />;
  if (!profile.data) return <Loading />;
  const player = profile.data;
  const games = history.data?.pages.flatMap(p => p.items) ?? [];
  return <>
    <Link className="back" to="/leaderboard"><ArrowLeft /> Global Leaderboard</Link>
    <h1>{player.username}</h1>
    <p className="stats-note">View career ranked totals and stats by map and weapon.</p>
    <dl>
      <div><dt>Rating</dt><dd>{player.eloRating} PTS</dd></div>
      <div><dt>Global Rank</dt><dd>{rankLabel(player.rank)}</dd></div>
      <div><dt>W-L / Win %</dt><dd>{player.wins}-{player.losses} / {percent(player.wins, player.wins + player.losses)}</dd></div>
      <div><dt>K/D</dt><dd>{player.kd.toFixed(2)}</dd></div>
      <div><dt>HS Kills %</dt><dd>{percent(player.headshots ?? 0, player.kills ?? 0)}</dd></div>
    </dl>
    <div className="splits">
      <section><h2>By Map</h2><Breakdown rows={player.byMap} /></section>
      <section><h2>By Weapon{map && " / " + mapLabel(map)}</h2>
        <Breakdown weapon rows={map ? player.byMapWeapon.filter(row => row.mapName === map) : player.byWeapon} />
      </section>
    </div>
    <div className="row history">
      <h2>Match History</h2>
      <Filter label="Map" value={map} change={setMap} options={{ "": "All",
        ...Object.fromEntries((config.data?.mapPool ?? player.byMap.map(row => row.mapName!)).map(m => [m, mapLabel(m)])),
      }} />
    </div>
    {config.error && <Failure error={config.error} retry={config.refetch} />}
    {games.length > 0 && <p className="stats-note">Click a rating change to see the calculation or an opponent’s name to view their stats.</p>}
    {history.isPending ? <Loading /> : null}
    <ul className="games">{games.map(match => <Game match={match} id={id} key={match.matchId} />)}</ul>
    {history.isSuccess && !games.length ? <p className="empty">No matches found.</p> : null}
    {history.isError ? <Failure error={history.error} retry={history.isFetchNextPageError ? () => void history.fetchNextPage() : history.refetch} /> :
      history.hasNextPage ? <button className="more" disabled={history.isFetching} onClick={() => void history.fetchNextPage()}>
        {history.isFetching ? "Loading…" : "Load More"}</button> : null}
  </>;
}
