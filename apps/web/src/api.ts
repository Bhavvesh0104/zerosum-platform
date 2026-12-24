type Player = { id: string; username: string; eloRating: number };
type Session = { accessToken: string; player: Player & { email: string } };
export type Standing = Player & { wins: number; losses: number; rank: number };
export type Profile = Standing & { createdAt: string; winRate: number };
export type Board = { items: Standing[]; currentPlayer?: Standing };
export type Config = {
  mapPool: string[];
  rules: { maxRounds: number; roundsToWin: number; killLimit: number; timeLimitSec: number };
};
export type Match = {
  matchId: string; playedAt: string; kills: number; deaths: number; headshots: number;
  eloBefore: number; eloAfter: number; eloDelta: number; mode: "ranked" | "custom";
  result: "win" | "draw" | "forfeit"; winnerId: string | null; playerAId: string;
  playerBId: string; mapName: string; winnerScore: number; loserScore: number; durationSec: number;
  metadata?: { eloBreakdown?: { effectiveK: number; margin: number; burned: number } };
};
export type HistoryPage = { items: Match[]; nextCursor: string | null };
export type Credentials = { password: string } & ({ identifier: string } | { username: string; email: string });

export class ApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

const base = (import.meta.env.VITE_API_BASE_URL ?? "").replace(/\/$/, "");
async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(base + path, { ...init, credentials: "include" });
  if (!response.ok) {
    const body = await response.json().catch(() => null) as {
      error?: { message?: string; details?: { path: string[]; code: string }[] };
    } | null;
    const fields = body?.error?.details?.map(issue => issue.path.join(".")).filter(Boolean);
    throw new ApiError(response.status, fields?.length ? "Check " + fields.join(", ") :
      body?.error?.message ?? "Request failed (" + response.status + ")");
  }
  return response.status === 204 ? undefined as T : response.json();
}

export function get<T>(path: string, signal?: AbortSignal) {
  return request<T>("/api/v1" + path, { signal });
}

export async function ready() {
  const health = await request<{ status: string }>("/health/ready", { signal: AbortSignal.timeout(60000) });
  if (health.status !== "ready") throw new Error("API unavailable");
  return true;
}

function auth<T>(action: string, body?: Credentials) {
  return request<T>("/api/v1/auth/" + action, {
    method: "POST",
    ...(body ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}),
  });
}

// One instance per React root. Only the player snapshot is exposed to views.
export function createClient() {
  let session: Session | null = null;
  let refreshPromise: Promise<void> | undefined;
  let loggingOut = false;
  const listeners = new Set<() => void>();
  function update(next: Session | null) {
    session = next;
    listeners.forEach(notify => notify());
  }

  function refresh() {
    if (!refreshPromise) {
      const rotate = async () => {
        try {
          update(await auth<Session>("refresh"));
        } catch (error) {
          if (!(error instanceof ApiError && error.status === 401)) throw error;
          update(null);
        }
      };
      // Also serialize cookie rotation across tabs where Web Locks are available.
      const work = globalThis.navigator?.locks?.request("zerosum-session", rotate) ?? rotate();
      refreshPromise = Promise.resolve(work).finally(() => { refreshPromise = undefined; });
    }
    return refreshPromise;
  }

  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    player: () => session?.player,
    refresh,
    async signIn(fields: Credentials) {
      await refreshPromise;
      update(await auth<Session>("identifier" in fields ? "login" : "register", fields));
    },
    async logout() {
      loggingOut = true;
      try {
        await refreshPromise?.catch(() => undefined);
        await auth<void>("logout");
        update(null);
      } finally {
        loggingOut = false;
      }
    },
    async leaderboard(offset: number, signal?: AbortSignal) {
      const path = "/api/v1/leaderboard?limit=50&offset=" + offset;
      const attempt = () => request<Board>(path, {
        signal, headers: session ? { Authorization: "Bearer " + session.accessToken } : {},
      });
      const sent = session;
      try {
        return await attempt();
      } catch (error) {
        if (!sent || !(error instanceof ApiError && error.status === 401)) throw error;
        // A late 401 may arrive after another request has already rotated.
        if (session === sent && !loggingOut) await refresh();
        if (session?.player.id !== sent.player.id) throw error;
        return attempt();
      }
    },
  };
}
export type Client = ReturnType<typeof createClient>;
