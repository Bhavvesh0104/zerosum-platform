import { useDeferredValue, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { get, type Client, type Config, type Standing } from "./api";

export const percent = (n: number, total: number) => total ? (100 * n / total).toFixed(1) + "%" : "—";

export function Loading() {
  return <div role="status" className="grid gap-2 py-6 motion-safe:animate-pulse">
    <span className="sr-only">Loading…</span>
    {Array.from({ length: 6 }, (_, i) => <div className="h-12 bg-white/5" key={i} />)}
  </div>;
}

export function Failure({ error, retry }: { error: Error; retry: () => void }) {
  return <div role="alert">{error.message} <button onClick={retry}>Retry</button></div>;
}

const mapLabel = (name: string) => name.replace(/^L_/, "");

function Rules({ filters, change }: { filters: URLSearchParams; change: (key: string, value: string) => void }) {
  const config = useQuery({ queryKey: ["ranked", "config"], staleTime: 300000,
    queryFn: ({ signal }) => get<Config>("/config/ranked", signal) });
  if (config.error) return <Failure error={config.error} retry={config.refetch} />;
  if (!config.data) return <p role="status">Loading ranked rules…</p>;
  const { rules, mapPool } = config.data;
  return <>
    <p className="rules">Bo{rules.maxRounds} · First to {rules.roundsToWin} · {rules.killLimit} kills / {rules.timeLimitSec / 60} min
    <span>{mapPool.map(mapLabel).join("  /  ")}</span></p>
    <div className="flex flex-wrap gap-4 mt-4">
      {Object.entries({
        sort: { rating: "Rating", kd: "K/D", winRate: "Win %" },
        map: Object.fromEntries(mapPool.map(m => [m, mapLabel(m)])),
        weapon: Object.fromEntries(Object.keys(config.data.weapons).map(w => [w, w === "AK103" ? "AK-103" : w])),
      }).map(([key, options]) => <label key={key}>
        {{ sort: "Sort by", map: "Map", weapon: "Weapon" }[key]}{" "}
        <select className="bg-[#0c1114] p-2" value={filters.get(key) ?? (key === "sort" ? "rating" : "")}
          onChange={event => change(key, event.target.value)}>
          {key !== "sort" && <option value="">All</option>}
          {Object.entries(options).map(([value, name]) => <option value={value} key={value}>{name}</option>)}
        </select>
      </label>)}
    </div>
    {!!filters.size && <small>Requires 5 {filters.get("sort") === "winRate" ? "decisions" : "games"} in this selection.</small>}
  </>;
}

function Row({ player, self }: { player: Standing; self: boolean }) {
  const { rank, username, id, eloRating, wins, losses } = player;
  const rate = wins + losses ? 100 * wins / (wins + losses) : 0;
  return <tr className={self ? "self" : ""}>
    <td><span className={"rank r" + rank}>{String(rank).padStart(2, "0")}</span></td>
    <td><Link to={"/players/" + id}>{username}</Link></td>
    <td className="rating">{eloRating} pts</td>
    <td>{player.kd?.toFixed(2) ?? "—"}</td>
    <td>{player.headshots ?? "—"}</td>
    <td>{percent(player.headshots ?? 0, player.kills ?? 0)}</td>
    <td>{wins}<span className="muted">–</span>{losses}</td>
    <td><span className="meter"><span style={{ width: rate + "%" }} /></span>{percent(wins, wins + losses)}</td>
  </tr>;
}

export function Leaderboard({ client, userId }: { client: Client; userId?: string }) {
  const [params, setParams] = useSearchParams();
  const page = Number(params.get("page") ?? 1);
  const offset = Number.isInteger(page) && page > 0 && page <= 42949673 ? (page - 1) * 50 : 0;
  const [search, setSearch] = useState("");
  const filter = useDeferredValue(search).trim().toLowerCase();
  const filters = new URLSearchParams();
  for (const [key, allowed] of Object.entries({
    sort: ["kd", "winRate"], map: ["L_Eden", "L_Monolith", "L_Nexus"], weapon: ["MP7", "MP5", "M4A1", "AK103"],
  })) {
    const value = params.get(key);
    if (value && allowed.includes(value)) filters.set(key, value);
  }
  const board = useQuery({
    queryKey: ["ranked", "board", userId, offset, filters.toString()],
    queryFn: ({ signal }) => client.leaderboard(offset, signal, filters.toString()),
  });
  const items = board.data?.items ?? [];
  const current = board.data?.currentPlayer;
  const visible = items.filter(p => p.username.toLowerCase().includes(filter));
  const total = board.data?.totalPlayers ?? 0;
  function move(step: number) {
    setSearch("");
    setParams({ ...Object.fromEntries(filters), page: String(offset / 50 + 1 + step) });
    window.scrollTo(0, 0);
  }
  return <>
    <section className="hero">
      <div className="eyebrow">Ranked &nbsp; / &nbsp; 1v1</div>
      <h1>Global Leaderboard</h1>
      <Rules filters={filters} change={(key, value) => {
        setSearch("");
        const next = new URLSearchParams(filters);
        if (!value || value === "rating") next.delete(key);
        else next.set(key, value);
        setParams(next);
      }} />
    </section>
    {current ? <Link className="standing flex flex-wrap gap-4 items-center" to={"/players/" + current.id}>
      <strong>Your Standing</strong><b>#{current.rank}</b><span className="ml-auto">Rating: {current.eloRating} pts</span>
      <span>{current.wins}W – {current.losses}L</span>
    </Link> : null}
    <div className="toolbar flex items-center justify-between gap-3">
      <h2>Standings <small>{board.data ? visible.length + " / " + items.length : ""}</small></h2>
      <label className="search"><span className="sr-only">Search players on this page</span>
        <input type="search" value={search} placeholder="Search this page" onChange={e => setSearch(e.target.value)} />
      </label>
    </div>
    {board.isPending ? <Loading /> : board.isError ? <Failure error={board.error} retry={board.refetch} /> :
      visible.length ? <div className="overflow-x-auto"><table className="min-w-[860px]" style={{ tableLayout: "auto" }}>
        <thead><tr><th>Rank</th><th>Player</th><th>Rating{!filters.has("sort") && " ↓"}</th>
          <th>K/D{filters.get("sort") === "kd" && " ↓"}</th><th>Headshot Kills</th><th>HS Kills %</th>
          <th>W–L</th><th>Win %{filters.get("sort") === "winRate" && " ↓"}</th></tr></thead>
        <tbody>{visible.map(player => <Row key={player.id} player={player} self={userId === player.id} />)}</tbody>
      </table></div> : <p className="empty">{filter ? "No matches on this page. Clear the search or try another page." :
        offset ? "No further players. Go back to the previous page." : filters.size ? "No qualifying players for these filters." : "No standings yet. Register to join the ladder."}</p>}
    <div className="flex gap-2 items-center mt-5">
      <small className="mr-auto">Page {offset / 50 + 1}{total ? ` of ${Math.ceil(total / 50)} (${total} players)` : ""}{items.length ? ` · Ranks ${offset + 1}–${offset + items.length}` : ""}</small>
      <button disabled={!offset} onClick={() => move(-1)}>Prev</button>
      <button disabled={offset + 50 >= total || offset + 50 > 2147483647} onClick={() => move(1)}>Next</button>
    </div>
  </>;
}
