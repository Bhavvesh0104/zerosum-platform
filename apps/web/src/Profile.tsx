import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { Link, useParams } from "react-router-dom";
import { get, type HistoryPage, type Match, type Profile } from "./api";
import { Failure, Loading, percent } from "./Leaderboard";

function elapsed(time: string) {
  const minutes = Math.max(0, Math.floor((Date.now() - Date.parse(time)) / 60000));
  if (!minutes) return "Just now";
  if (minutes < 60) return minutes + "m ago";
  if (minutes < 1440) return Math.floor(minutes / 60) + "h ago";
  return Math.floor(minutes / 1440) + "d ago";
}

function Game({ match: m, id }: { match: Match; id: string }) {
  const won = m.winnerId === id;
  const result = m.result === "win" ? won ? "win" : "loss" : m.result;
  const breakdown = m.eloBreakdown;
  const scores = [m.winnerScore, m.loserScore];
  return <li>
    <div className="game">
      <b className={result}>{result}</b>
      <strong>{m.mapName.replace(/^L_/, "")}</strong>
      <span>{(won ? scores : scores.reverse()).join(" – ")}</span>
      <span>{m.kills} K / {m.deaths} D / {m.headshots} HS</span>
      <b className={m.eloDelta > 0 ? "win" : m.eloDelta < 0 ? "loss" : "draw"}>
        {m.eloDelta > 0 ? "+" : ""}{m.eloDelta} ELO
      </b>
      <time dateTime={m.playedAt} title={new Date(m.playedAt).toLocaleString()}>{elapsed(m.playedAt)}</time>
    </div>
    {breakdown ? <details><summary>Rating calculation</summary>
      Effective K {breakdown.kEffective.toFixed(2)} &middot; MOV {breakdown.movMultiplier.toFixed(3)}{" "}
      &middot; Expected score {percent(breakdown.expectedScore, 1)} &middot; Forfeit burn {breakdown.forfeitPenaltyBurned}
      {" "}&middot; Ladder source {breakdown.lookupSource}
    </details> : null}
  </li>;
}

export default function PlayerProfile() {
  const id = useParams().id?.toLowerCase() ?? "";
  const valid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id);
  const path = "/players/" + id;
  const profile = useQuery({
    queryKey: ["ranked", "profile", id], enabled: valid,
    queryFn: ({ signal }) => get<Profile>(path, signal),
  });
  const history = useInfiniteQuery({
    queryKey: ["ranked", "history", id], enabled: valid,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) => get<HistoryPage>(path + "/matches?limit=20" +
      (pageParam ? "&cursor=" + encodeURIComponent(pageParam) : ""), signal),
    getNextPageParam: last => last.nextCursor,
  });
  if (!valid) return <Link to="/">Invalid player ID · Back to leaderboard</Link>;
  if (profile.error) return <Failure error={profile.error} retry={profile.refetch} />;
  if (!profile.data) return <Loading />;
  const player = profile.data;
  const games = history.data?.pages.flatMap(p => p.items) ?? [];
  const totals = games.reduce((sum, m) => ({
    kills: sum.kills + m.kills, deaths: sum.deaths + m.deaths, hs: sum.hs + m.headshots,
  }), { kills: 0, deaths: 0, hs: 0 });
  return <>
    <Link className="eyebrow" to="/">← Global Leaderboard</Link>
    <h1>{player.username}</h1>
    <dl className="grid grid-cols-2 md:grid-cols-4 gap-3 my-7">
      <div><dt>Current ELO</dt><dd>{player.eloRating}</dd></div>
      <div><dt>Global rank</dt><dd>#{player.rank}</dd></div>
      <div><dt>W–L / Win %</dt><dd>{player.wins}–{player.losses} <small>{percent(player.wins, player.wins + player.losses)}</small></dd></div>
      <div><dt>K/D / Headshot %</dt><dd>{totals.deaths ? (totals.kills / totals.deaths).toFixed(2) : "—"} <small>{percent(totals.hs, totals.kills)}</small></dd>
        <small>Across {games.length} loaded matches</small></div>
    </dl>
    <h2>Match history</h2>
    {history.isPending ? <Loading /> : null}
    <ul className="my-4">{games.map(match => <Game match={match} id={id} key={match.matchId} />)}</ul>
    {history.isSuccess && !games.length ? <p className="empty">Completed matches will appear here.</p> : null}
    {history.isError ? <Failure error={history.error} retry={history.isFetchNextPageError ? () => void history.fetchNextPage() : history.refetch} /> :
      history.hasNextPage ? <button disabled={history.isFetching} onClick={() => void history.fetchNextPage()}>
        {history.isFetching ? "Loading…" : "Load More"}</button> : null}
  </>;
}
