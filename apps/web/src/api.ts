type Player = { id: string; username: string; eloRating: number };
type Session = { accessToken: string; player: Player & { email: string } };
export type Standing = Player & { kd: number; kills?: number; headshots?: number; wins: number; losses: number; rank: number | null };
export type Split = {
  mapName?: string; weapon?: string; games: number; kills: number; deaths: number;
  headshots: number; wins: number; losses: number; kd: number; winRate: number;
};
export type Profile = Standing & {
  createdAt: string; winRate: number; byMap: Split[]; byWeapon: Split[]; byMapWeapon: Split[];
};
type Account = Profile & { email: string; email2faEnabled: boolean };
type Board = { totalPlayers: number; items: Standing[]; currentPlayer?: Standing | null };
export type Config = {
  weapons: Record<string, {
    rpm: number; damage: { near: number; mid: number; far: number };
    falloffMeters: number[]; headshotMultiplier: number;
  }>;
  mapPool: string[];
  rules: { maxRounds: number; roundsToWin: number; killLimit: number; timeLimitSec: number };
};
export type Match = {
  opponent: { id: string; username: string };
  matchId: string; playedAt: string; kills: number; deaths: number; headshots: number;
  eloBefore: number; eloAfter: number; eloDelta: number; mode: "ranked" | "custom";
  result: "win" | "draw" | "forfeit"; winnerId: string | null; playerAId: string;
  playerBId: string; mapName: string; winnerScore: number; loserScore: number; durationSec: number;
  eloBreakdown?: {
    model: "bo3-v2"; kEffective: number; movMultiplier: number; expectedScore: number;
    forfeitPenaltyBurned: number; lookupSource: "valkey" | "postgres";
  };
};
export type HistoryPage = { items: Match[]; nextCursor: string | null };
type Credentials = { password: string } & ({ identifier: string } | { username: string; email: string });

export class ApiError extends Error {
  constructor(readonly status: number, message: string, readonly code?: string) {
    super(message);
  }
}

const base = (import.meta.env.VITE_API_BASE_URL ?? "").replace(/\/$/, "");
function errorMessage(body: unknown, status: number) {
  const fallback = "Request failed (" + status + ")";
  if (!body || typeof body !== "object" || !("error" in body)) return fallback;
  const error = body.error;
  if (!error || typeof error !== "object") return fallback;
  if ("details" in error && Array.isArray(error.details)) {
    const fields = error.details.flatMap((issue: unknown) => {
      if (!issue || typeof issue !== "object" || !("path" in issue) || !Array.isArray(issue.path)) return [];
      return issue.path.filter(part => typeof part === "string");
    });
    if (fields.length) return "Check " + fields.join(", ");
  }
  return "message" in error && typeof error.message === "string" ? error.message : fallback;
}

async function send(path: string, init: RequestInit) {
  const response = await fetch(base + path, { ...init, credentials: "include" });
  if (!response.ok) {
    const body: unknown = await response.json().catch(() => null);
    throw new ApiError(response.status, errorMessage(body, response.status), (body as { error?: { code?: string } } | null)?.error?.code);
  }
  return response;
}

async function request<T>(path: string, init: RequestInit): Promise<T> {
  return (await send(path, init)).json();
}

export function get<T>(path: string, signal?: AbortSignal) {
  return request<T>("/api/v1" + path, { signal });
}

export async function ready() {
  const health = await request<{ status: string }>("/health/ready", { signal: AbortSignal.timeout(60000) });
  if (health.status !== "ready") throw new Error("API unavailable");
  return true;
}

function auth(action: string, body?: Record<string, string>) {
  return send("/api/v1/auth/" + action, {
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
          const response = await auth("refresh?optional=1");
          update(response.status === 204 ? null : await response.json());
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

  async function authorized(path: string, init: RequestInit) {
    const sent = session;
    const attempt = () => send("/api/v1" + path, {
      ...init, headers: { ...init.headers, ...(session && { Authorization: "Bearer " + session.accessToken }) },
    });
    try {
      return await attempt();
    } catch (error) {
      // Wrong codes and passwords are also 401s. Never replay those attempts.
      if (!sent || !(error instanceof ApiError && error.status === 401) ||
          (error.code && error.code !== "UNAUTHORIZED")) throw error;
      if (session === sent && !loggingOut) await refresh();
      if (session?.player.id !== sent.player.id) throw error;
      return attempt();
    }
  }

  return {
    async account(signal?: AbortSignal): Promise<Account> {
      return (await authorized("/players/me", { signal })).json();
    },
    async twoFactor(enabled: boolean, proof: { password: string } | { code: string }) {
      await authorized("/auth/2fa/" + ("password" in proof ? "request" : "confirm"), {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ enabled, ...proof }),
      });
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    player: () => session?.player,
    refresh,
    async signIn(fields: Credentials) {
      // A restored session already satisfies sign-in. Do not request another code.
      if (refreshPromise) await refreshPromise;
      if (session) return undefined;
      const response = await auth("identifier" in fields ? "login" : "register", fields);
      if (response.status === 202) return ((await response.json()) as { challengeId: string }).challengeId;
      update(await response.json());
      return undefined;
    },
    async verify(challengeId: string, code: string) {
      update(await (await auth("login/verify", { challengeId, code })).json());
    },
    async requestReset(email: string) {
      await auth("password/reset/request", { email });
    },
    async reset(email: string, code: string, newPassword: string) {
      await auth("password/reset/confirm", { email, code, newPassword });
      update(null);
    },
    async logout() {
      loggingOut = true;
      try {
        await refreshPromise?.catch(() => undefined);
        await send("/api/v1/auth/logout", { method: "POST" });
        update(null);
      } finally {
        loggingOut = false;
      }
    },
    async leaderboard(offset: number, signal?: AbortSignal, filters = "") {
      const path = "/leaderboard?limit=50&offset=" + offset + (filters ? "&" + filters : "");
      return (await authorized(path, { signal })).json() as Promise<Board>;
    },
  };
}
export type Client = ReturnType<typeof createClient>;
