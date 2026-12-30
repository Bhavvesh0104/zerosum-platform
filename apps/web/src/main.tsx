import { type CSSProperties, StrictMode, lazy, Suspense, useEffect, useState, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, Link, Navigate, NavLink, Outlet, Route, Routes, useLocation } from "react-router-dom";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { ApiError, createClient, ready } from "./api";
import { Leaderboard, Loading } from "./Leaderboard";
import { Home, maps, still } from "./Home";
import { PlayerMenu } from "./PlayerMenu";
import { Menu, X } from "./Icons";
import "./style.css";

const Account = lazy(() => import("./Account"));
const Auth = lazy(() => import("./Auth"));
const Profile = lazy(() => import("./Profile"));
const Privacy = lazy(() => import("./Privacy"));
const queries = new QueryClient({ defaultOptions: { queries: {
  staleTime: 30000,
  retry: (count, error) => count < 1 && !(error instanceof ApiError && error.status < 500),
} } });

function App() {
  const { pathname: rawPath, hash, key } = useLocation();
  const pathname = rawPath.replace(/\/+$/, "") || "/";
  const aboutKey = hash === "#about" ? key : null;
  const [menu, setMenu] = useState(false);
  useEffect(() => setMenu(false), [key]);
  const [arena, setArena] = useState(() => {
    try { return maps.find(name => name === localStorage.getItem("map")) ?? "Monolith"; }
    catch { return "Monolith"; }
  });
  function select(name: string) {
    setArena(name);
    try { localStorage.setItem("map", name); } catch { /* Storage is optional. */ }
  }
  useEffect(() => {
    if (pathname === "/" && aboutKey) {
      const about = document.getElementById("about");
      about?.focus({ preventScroll: true });
      about?.scrollIntoView({ behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth" });
    } else {
      window.scrollTo(0, 0);
    }
  }, [pathname, aboutKey]);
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

  const credentialsPage = ["/login", "/register"].includes(pathname.toLowerCase());
  const restoring = restore.isPending || restore.isFetching;
  const restoreError = restore.isError && !player && !restoring;
  const retryRestore = <p role="alert">Session restore failed. <button onClick={() => void restore.refetch()}>Retry</button></p>;

  async function logout() {
    setMenu(false);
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
    <header id="top" tabIndex={-1} className={pathname === "/" && !waking && !notice && !(restore.isError && !player) ? "over" : ""}>
      <div className="wrap row">
        <Link className="brand wordmark" to="/">ZeroSum</Link>
        <nav id="navigation" className={menu ? "shown" : ""} onClick={event => {
          if ((event.target as Element).closest("a")) setMenu(false);
        }}>
          <NavLink to="/">Overview</NavLink>
          <NavLink to="/leaderboard">Leaderboard</NavLink>
          <Link to="/#about">Links</Link>
          {player ? (
            <PlayerMenu player={player} logout={logout} leaving={leaving} />
          ) : (
            <>
              <NavLink className="push" to="/login">
                Sign In
              </NavLink>
              <Link className="outline" to="/register">
                Create Account
              </Link>
            </>
          )}
        </nav>
        <button
          className="menu"
          aria-label="Menu"
          aria-controls="navigation"
          aria-expanded={menu}
          onClick={() => setMenu(!menu)}
        >
          {menu ? <X /> : <Menu />}
        </button>
      </div>
    </header>
    <main style={{ "--arena": "url(" + still(arena) + ")" } as CSSProperties}>
      {waking ? <p className="banner" role="status">The server is waking up from sleep, which can take up to a minute. Retrying automatically.</p> : null}
      {notice ? <p role="alert">{notice}</p> : null}
      {restoreError && !credentialsPage ? retryRestore : null}
      <Suspense fallback={<Loading />}>
        <Routes>
          <Route path="/" element={<Home arena={arena} select={select} />} />
          <Route element={<div className="auth">
            <Outlet />
            <div className="scene"><span className="wordmark">ZeroSum</span></div>
          </div>}>
            {["/register", "/login", "/forgot-password", "/reset-password"].map(path =>
              <Route key={path} path={path} element={player && (path === "/register" || path === "/login")
                ? <Navigate replace to={"/players/" + player.id} />
                : (path === "/login" || path === "/register") && restoring
                  ? <Loading />
                  : <Auth key={path} path={path} client={client} />} />)}
            <Route path="/account" element={player
              ? <Account logout={logout} leaving={leaving} key={player.id} client={client} id={player.id} />
              : restore.isPending ? <Loading /> : <Navigate replace to="/login" />} />
          </Route>
          <Route element={<div className="wrap page"><Outlet /></div>}>
            <Route path="/leaderboard" element={restore.isPending && !player && !waking
              ? <Loading /> : <Leaderboard client={client} userId={player?.id} />} />
            <Route path="/players/:id" element={<Profile key={pathname} />} />
            <Route path="/privacy" element={<Privacy />} />
            <Route path="*" element={<Link to="/leaderboard">Page unavailable / Back to leaderboard</Link>} />
          </Route>
        </Routes>
      </Suspense>
    </main>
    <footer>
      <div className="wrap row">
        <Link to="/privacy">Privacy</Link>
        <a href="#top">Back to top ↑</a>
      </div>
    </footer>
  </>;
}

createRoot(document.getElementById("root")!).render(
  <StrictMode><QueryClientProvider client={queries}><BrowserRouter><App /></BrowserRouter></QueryClientProvider></StrictMode>,
);
