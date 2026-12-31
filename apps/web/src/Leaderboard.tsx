import { useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { get, type Client, type Config, type Standing } from "./api";
import { ChevronDown, ChevronLeft, ChevronRight, Search } from "./Icons";

export const rankLabel = (rank: number | null) => rank === null ? "Unranked" : "#" + rank;
export const percent = (n: number, total: number) => total && n ? (100 * n / total).toFixed(1) + "%" : "0%";

export function Loading() {
  return <p role="status" className="loading">Loading...</p>;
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
  return <label>{label}
    <select value={value} onChange={event => change(event.target.value)}>
      {Object.entries(options).map(([key, name]) => <option key={key} value={key}>{name}</option>)}
    </select>
  </label>;
}

function Row({ player, self }: { player: Standing; self: boolean }) {
  const { rank, username, id, eloRating, wins, losses } = player;
  return <Link className={self ? "entry self" : "entry"} to={"/players/" + id}>
    <b>{rankLabel(rank)}</b>
    <strong title={username}>{username}</strong>
    <b>{eloRating} PTS</b>
    <span>{player.kd?.toFixed(2) ?? "-"}</span>
    <span>{percent(player.headshots ?? 0, player.kills ?? 0)}</span>
    <span>{wins}-{losses}</span>
    <span>{percent(wins, wins + losses)}</span>
  </Link>;
}

const sorts = { "": "Rating", kd: "K/D", hs: "HS Kills %", winRate: "Win %" };
const ratio = (row: Standing) => row.kills ? (row.headshots ?? 0) / row.kills : 0;

// The API's K/D order selects the same five-game pool and includes both counts.
// Never present a single page sorted in isolation as the overall leaderboard.
export async function headshotBoard(client: Client, query: string, signal: AbortSignal) {
  const filters = new URLSearchParams(query);
  filters.set("sort", "kd");
  const load = (offset: number) => client.leaderboard(offset, signal, filters.toString());
  const first = await load(0);
  if (first.totalPlayers > 1000) {
    throw new Error("HS Kills % sorting supports up to 1,000 players. Narrow the search or select a map or weapon.");
  }
  const rows = [...first.items];
  for (let offset = 50; offset < first.totalPlayers; offset += 50) {
    rows.push(...(await load(offset)).items);
  }
  if (new Set(rows.map(row => row.id)).size !== first.totalPlayers || rows.length !== first.totalPlayers) {
    throw new Error("Standings changed during loading. Please retry.");
  }
  const items = rows.sort((a, b) => ratio(b) - ratio(a)).map((row, i) => ({ ...row, rank: i + 1 }));
  return { items, totalPlayers: items.length, currentPlayer: items.find(row => row.id === first.currentPlayer?.id) };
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
  for (const [key, allowed] of Object.entries({ sort: Object.keys(sorts), map: maps, weapon: weapons })) {
    const value = params.get(key);
    if (value && allowed.includes(value)) filters.set(key, value);
  }
  const scoped = !!filters.size;
  if (filter.trim()) filters.set("search", filter.trim());
  const hs = filters.get("sort") === "hs";
  const board = useQuery({
    enabled: !!config.data,
    queryKey: ["ranked", "board", userId, hs ? 0 : offset, filters.toString()],
    queryFn: ({ signal }) => hs ? headshotBoard(client, filters.toString(), signal) : client.leaderboard(offset, signal, filters.toString()),
  });
  const rows = board.data?.items ?? [];
  const items = hs ? rows.slice(offset, offset + 50) : rows;
  const current = board.data?.currentPlayer;
  const total = board.data?.totalPlayers ?? 0;
  function move(step: number) {
    setParams({ ...Object.fromEntries(filters), page: String(offset / 50 + 1 + step) });
    window.scrollTo(0, 0);
  }
  if (config.error) return <Failure error={config.error} retry={config.refetch} />;
  if (!config.data) return <Loading />;
  function change(key: string, value: string) {
    const next = new URLSearchParams(filters);
    if (value) next.set(key, value);
    else next.delete(key);
    setParams(next);
  }
  return <>
    <h1>Global Leaderboard</h1>
    <p className="stats-note">
      Compare global ranked standings by rating, K/D, HS Kills %, W-L record and win rate.
      Filter by player, map or weapon, or click any player to see their full profile and stats.
    </p>
    <div className="filters">
      <label className="search">Filter player
        <div><Search /><input type="search" maxLength={32} value={search} placeholder="Username" onChange={e => setSearch(e.target.value)} /></div>
      </label>
      <Filter label="Sort by" options={sorts}
        value={filters.get("sort") ?? ""} change={v => change("sort", v)} />
      <Filter label="Map" options={{ "": "All", ...Object.fromEntries(maps.map(m => [m, mapLabel(m)])) }}
        value={filters.get("map") ?? ""} change={v => change("map", v)} />
      <Filter label="Weapon" options={{ "": "All", ...Object.fromEntries(weapons.map(w => [w, weaponLabel(w)])) }}
        value={filters.get("weapon") ?? ""} change={v => change("weapon", v)} />
    </div>
    {scoped && <small className="qualification">Requires 5 {filters.get("sort") === "winRate" ? "decided matches" : "games"} in this selection.{hs && filter && " HS ranks reflect matching players."}</small>}
    {current && <Link className="standing" to={"/players/" + current.id}>
      Your Standing <b>{rankLabel(current.rank)}</b><strong>{current.eloRating} PTS</strong>
      <span>{current.wins}-{current.losses}</span><ChevronRight />
    </Link>}
    {board.isPending ? <Loading /> : board.isError ? <Failure error={board.error} retry={board.refetch} /> :
      items.length ? <div className="board">
        <div className="entry headings">
          {["Rank", "Player", "Rating", "K/D", "HS Kills %", "W-L", "Win %"].map(label =>
            <span key={label}>{label}{label === sorts[(filters.get("sort") ?? "") as keyof typeof sorts] && <ChevronDown />}</span>)}
        </div>
        {items.map(player => <Row key={player.id} player={player} self={userId === player.id} />)}
      </div> : <p className="empty">{filter ? "No players match your search." :
        offset ? "No further players. Go back to the previous page." : filters.size ? "No qualifying players for these filters." : "No standings yet. Win or lose a match to join the ladder."}</p>}
    <div className="pagination">
      <small>Page {offset / 50 + 1}{total ? ` of ${Math.ceil(total / 50)} (${total} player${total === 1 ? "" : "s"})` : ""}{items.length ? ` / ${filter ? "Results" : "Ranks"} ${offset + 1}-${offset + items.length}` : ""}</small>
      <button disabled={!offset || board.isFetching} onClick={() => move(-1)}><ChevronLeft />Prev</button>
      <button disabled={board.isFetching || offset + 50 >= total || offset + 50 > 2147483647} onClick={() => move(1)}>Next<ChevronRight /></button>
    </div>
  </>;
}
