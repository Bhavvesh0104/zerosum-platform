import { useEffect, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { get, type Client, type Config, type Standing } from "./api";

export const percent = (n: number, total: number) => total && n ? (100 * n / total).toFixed(1) + "%" : "0%";

export function Loading() {
  return <div role="status" className="grid gap-2 py-6 motion-safe:animate-pulse">
    <span className="sr-only">Loading…</span>
    {Array.from({ length: 6 }, (_, i) => <div className="h-12 bg-white/5" key={i} />)}
  </div>;
}

export function Failure({ error, retry }: { error: Error; retry: () => void }) {
  return <div role="alert">{error.message} <button onClick={retry}>Retry</button></div>;
}

export const mapLabel = (name: string) => name.replace(/^L_/, "");
export const weaponLabel = (name: string) => name === "AK103" ? "AK-103" : name;
export function useConfig() {
  return useQuery({ queryKey: ["ranked", "config"], staleTime: 300000,
    queryFn: ({ signal }) => get<Config>("/config/ranked", signal) });
}

export function Filter({ label, value, options, change }: {
  label: string; value: string; options: Record<string, string>; change: (value: string) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  function close() {
    setOpen(false);
    ref.current?.querySelector("button")?.focus();
  }
  return <div className="filter" ref={ref}
    onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) setOpen(false); }}
    onKeyDown={e => { if (e.key === "Escape") close(); }}>
    <button aria-expanded={open} onClick={() => setOpen(!open)}>{label}: {options[value]} <span>⌄</span></button>
    {open && <div className="options">
      {Object.entries(options).map(([key, name]) => <button key={key} aria-pressed={key === value}
        onClick={() => { change(key); close(); }}>{name}</button>)}
    </div>}
  </div>;
}

function Row({ player, self }: { player: Standing; self: boolean }) {
  const { rank, username, id, eloRating, wins, losses } = player;
  return <tr className={self ? "self" : ""}>
    <td>#{rank}</td>
    <td><Link to={"/players/" + id}>{username}</Link></td>
    <td className="rating">{eloRating} PTS</td>
    <td>{player.kd?.toFixed(2) ?? "-"}</td>
    <td>{percent(player.headshots ?? 0, player.kills ?? 0)}</td>
    <td>{wins}-{losses}</td>
    <td>{percent(wins, wins + losses)}</td>
  </tr>;
}

export function Leaderboard({ client, userId }: { client: Client; userId?: string }) {
  const [params, setParams] = useSearchParams();
  const page = Number(params.get("page") ?? 1);
  const offset = Number.isInteger(page) && page > 0 && page <= 42949673 ? (page - 1) * 50 : 0;
  const config = useConfig();
  const filter = params.get("search") ?? "";
  const [search, setSearch] = useState(filter);
  useEffect(() => setSearch(filter), [filter]);
  useEffect(() => {
    if (filter === search.trim()) return;
    const timer = setTimeout(() => {
      const next = new URLSearchParams(params);
      next.delete("page");
      if (search.trim()) next.set("search", search.trim());
      else next.delete("search");
      setParams(next, { replace: true });
    }, 300);
    return () => clearTimeout(timer);
  }, [params, search, filter, setParams]);
  const maps = config.data?.mapPool ?? [];
  const weapons = Object.keys(config.data?.weapons ?? {});
  const filters = new URLSearchParams();
  for (const [key, allowed] of Object.entries({ sort: ["kd", "winRate"], map: maps, weapon: weapons })) {
    const value = params.get(key);
    if (value && allowed.includes(value)) filters.set(key, value);
  }
  const scoped = !!filters.size;
  if (filter.trim()) filters.set("search", filter.trim());
  const board = useQuery({
    enabled: !!config.data,
    queryKey: ["ranked", "board", userId, offset, filters.toString()],
    queryFn: ({ signal }) => client.leaderboard(offset, signal, filters.toString()),
  });
  const items = board.data?.items ?? [];
  const current = board.data?.currentPlayer;
  const total = board.data?.totalPlayers ?? 0;
  function move(step: number) {
    setParams({ ...Object.fromEntries(filters), page: String(offset / 50 + 1 + step) });
    window.scrollTo(0, 0);
  }
  if (config.error) return <Failure error={config.error} retry={config.refetch} />;
  if (!config.data) return <Loading />;
  const { rules } = config.data;
  function change(key: string, value: string) {
    const next = new URLSearchParams(filters);
    if (value) next.set(key, value);
    else next.delete(key);
    setParams(next);
  }
  return <>
    <h1>Global Leaderboard</h1>
    <p>First to {rules.roundsToWin} rounds, {rules.killLimit} kills or {Math.floor(rules.timeLimitSec / 60)}:{String(rules.timeLimitSec % 60).padStart(2, "0")} per round</p>
    <div className="toolbar">
      <label className="search"><span className="sr-only">Filter player</span>
        <input type="search" maxLength={32} value={search} placeholder="Filter player..." onChange={e => setSearch(e.target.value)} />
      </label>
      <Filter label="Sort by" options={{ "": "Rating", kd: "K/D", winRate: "Win %" }}
        value={filters.get("sort") ?? ""} change={v => change("sort", v)} />
      <Filter label="Map" options={{ "": "All", ...Object.fromEntries(maps.map(m => [m, mapLabel(m)])) }}
        value={filters.get("map") ?? ""} change={v => change("map", v)} />
      <Filter label="Weapon" options={{ "": "All", ...Object.fromEntries(weapons.map(w => [w, weaponLabel(w)])) }}
        value={filters.get("weapon") ?? ""} change={v => change("weapon", v)} />
    </div>
    {scoped && <small className="block mb-3">Requires 5 {filters.get("sort") === "winRate" ? "decided matches" : "games"} in this selection.</small>}
    {current && <Link className="standing flex flex-wrap gap-3 items-center" to={"/players/" + current.id}>
      <strong>Your Standing</strong><b>#{current.rank}</b><span className="ml-auto">{current.eloRating} PTS</span>
      <span>{current.wins}-{current.losses}</span>
    </Link>}
    {board.isPending ? <Loading /> : board.isError ? <Failure error={board.error} retry={board.refetch} /> :
      items.length ? <div className="overflow-x-auto"><table className="board">
        <thead><tr><th>Rank</th><th>Player</th><th>Rating{!filters.has("sort") && " ↓"}</th>
          <th>K/D{filters.get("sort") === "kd" && " ↓"}</th><th>HS Kills %</th>
          <th>W-L</th><th>Win %{filters.get("sort") === "winRate" && " ↓"}</th></tr></thead>
        <tbody>{items.map(player => <Row key={player.id} player={player} self={userId === player.id} />)}</tbody>
      </table></div> : <p className="empty">{filter ? "No players match your search." :
        offset ? "No further players. Go back to the previous page." : filters.size ? "No qualifying players for these filters." : "No standings yet. Register to join the ladder."}</p>}
    <div className="flex gap-2 items-center mt-5">
      <small className="mr-auto">Page {offset / 50 + 1}{total ? ` of ${Math.ceil(total / 50)} (${total} players)` : ""}{items.length ? ` / ${filter ? "Results" : "Ranks"} ${offset + 1}-${offset + items.length}` : ""}</small>
      <button disabled={!offset} onClick={() => move(-1)}>Prev</button>
      <button disabled={offset + 50 >= total || offset + 50 > 2147483647} onClick={() => move(1)}>Next</button>
    </div>
  </>;
}
