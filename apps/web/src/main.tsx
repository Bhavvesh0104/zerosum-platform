import { StrictMode, lazy, Suspense, useEffect, useState, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, Link, Navigate, NavLink, Route, Routes, useLocation } from "react-router-dom";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { ApiError, createClient, ready } from "./api";
import { Leaderboard, Loading } from "./Leaderboard";
import "@fontsource/barlow-condensed/latin-700.css";
import "./style.css";

const Account = lazy(() => import("./Account"));
const Auth = lazy(() => import("./Auth"));
const Profile = lazy(() => import("./Profile"));
const Privacy = lazy(() => import("./Privacy"));
const queries = new QueryClient({ defaultOptions: { queries: {
  staleTime: 30000,
  retry: (count, error) => count < 1 && !(error instanceof ApiError && error.status < 500),
} } });

function Home() {
  return <article className="max-w-2xl">
    <h1>ZeroSum</h1>
    <p>A competitive 1v1 shooter built with Unreal Engine 5.5.</p>
    <p><strong>Custom 1v1:</strong> Join a private lobby as a guest with a six-character code.</p>
    <p><strong>Ranked 1v1:</strong> First to 2 rounds, 5 kills or 3:00 per round.</p>
    <p><strong>Arenas:</strong> Eden, Monolith, Nexus<br /><strong>Arsenal:</strong> MP7, MP5, M4A1, AK-103</p>
    <a className="primary inline-block rounded px-4 py-3" href="https://github.com/Bhavvesh0104/zerosum-releases/releases/latest/download/ZeroSum-Win64-v0.1.0.zip">Download for Windows (v0.1.0)</a>
    <p><a href="https://github.com/Bhavvesh0104/zerosum-releases" target="_blank" rel="noopener noreferrer">For more info, visit ZeroSum on GitHub</a></p>
  </article>;
}

function App() {
  const { pathname } = useLocation();
  useEffect(() => { window.scrollTo(0, 0); }, [pathname]);
  const [client] = useState(createClient);
  const player = useSyncExternalStore(client.subscribe, client.player);
  const [leaving, setLeaving] = useState(false);
  const [notice, setNotice] = useState("");
  const [slow, setSlow] = useState(false);
  const health = useQuery({
    queryKey: ["health"], queryFn: ready, retry: true, retryDelay: 5000, staleTime: Infinity,
  });
  const waking = !health.data && (slow || health.failureCount > 0);
  useEffect(() => {
    if (health.data) {
      if (slow) void queries.invalidateQueries({ queryKey: ["ranked"] });
      return;
    }
    if (health.failureCount) setSlow(true);
    const timer = setTimeout(() => setSlow(true), 3000);
    return () => clearTimeout(timer);
  }, [health.data, health.failureCount, slow]);

  const restore = useQuery({
    queryKey: ["restore"], enabled: !!health.data && !player, retry: false, staleTime: Infinity,
    queryFn: async () => { await client.refresh(); return true; },
    refetchOnReconnect: false, refetchOnWindowFocus: false,
  });

  async function logout() {
    setLeaving(true);
    setNotice("");
    try {
      await client.logout();
      queries.removeQueries({ queryKey: ["ranked", "board", player?.id] });
    } catch {
      setNotice("Could not log out. Please retry.");
    } finally {
      setLeaving(false);
    }
  }

  return <>
    <header><div className="wrap flex items-center flex-wrap gap-x-8">
      <Link className="brand flex items-center gap-2" to="/">
        <svg width="31" height="28" viewBox="0 0 32 28" aria-hidden="true">
          <path fill="currentColor" d="M5 2H32L13 21H29L25 26H0L19 7H1Z"/>
          <path fill="currentColor" d="M2 11H11L5 17H0ZM30 17H21L27 11H32Z"/>
        </svg>ZEROSUM
      </Link>
      <nav className="flex gap-6"><NavLink to="/">Overview</NavLink><NavLink to="/leaderboard">Leaderboard</NavLink>
        {player && <NavLink to="/account">Account</NavLink>}</nav>
      <div className="ml-auto flex items-center gap-3">
        {player ? <>
          <Link className="account" to={"/players/" + player.id}>{player.username} ({player.eloRating} PTS)</Link>
          <button disabled={leaving} onClick={logout}>Logout</button>
        </> : <>
          <Link to="/login">Sign In</Link>
          <Link className="primary rounded px-3 py-2" to="/register">Create Account</Link>
        </>}
      </div>
    </div></header>
    <main className="wrap tabular-nums">
      {waking ? <p className="banner" role="status">Connecting to the server. Retrying automatically.</p> : null}
      {notice ? <p role="alert">{notice}</p> : null}
      {restore.isError && !player ? <p role="alert">Session restore failed. <button onClick={() => void restore.refetch()}>Retry</button></p> : null}
      <Suspense fallback={<Loading />}>
        <Routes>
          <Route path="/" element={<Home />} />
          {["/register", "/login", "/forgot-password", "/reset-password"].map(path =>
            <Route key={path} path={path} element={player && (path === "/register" || path === "/login")
              ? <Navigate replace to={"/players/" + player.id} />
              : <Auth key={path} path={path} client={client} />} />)}
          <Route path="/account" element={player
            ? <Account key={player.id} client={client} id={player.id} />
            : restore.isPending ? <Loading /> : <Navigate replace to="/login" />} />
          <Route path="/leaderboard" element={restore.isPending && !player && !waking
            ? <Loading /> : <Leaderboard client={client} userId={player?.id} />} />
          <Route path="/players/:id" element={<Profile key={pathname} />} />
          <Route path="/privacy" element={<Privacy />} />
          <Route path="*" element={<Link to="/leaderboard">Page unavailable / Back to leaderboard</Link>} />
        </Routes>
      </Suspense>
    </main>
    <footer><div className="wrap"><Link to="/privacy">Privacy</Link></div></footer>
  </>;
}

createRoot(document.getElementById("root")!).render(
  <StrictMode><QueryClientProvider client={queries}><BrowserRouter><App /></BrowserRouter></QueryClientProvider></StrictMode>,
);
