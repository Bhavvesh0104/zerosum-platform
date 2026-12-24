import { afterEach, expect, it, vi } from "vitest";
import { createClient } from "../src/api";

afterEach(() => vi.unstubAllGlobals());

const session = (accessToken: string) => Response.json({ accessToken, player: { id: "one" } });
const denied = () => new Response(null, { status: 401 });

it("shares a silent restore and treats a missing cookie as signed out", async () => {
  const fetcher = vi.fn(async () => denied());
  vi.stubGlobal("fetch", fetcher);
  const client = createClient();
  await Promise.all([client.refresh(), client.refresh()]);
  expect(fetcher).toHaveBeenCalledExactlyOnceWith("/api/v1/auth/refresh", { method: "POST", credentials: "include" });
  expect(client.player()).toBeUndefined();
});

it("rotates once for concurrent and late 401s, retrying with the new JWT", async () => {
  let rotations = 0;
  const late = Promise.withResolvers<Response>();
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (url.endsWith("/login")) return session("old");
    if (url.endsWith("/refresh")) {
      rotations++;
      return session("new");
    }
    if (new Headers(init.headers).get("Authorization") === "Bearer new") return Response.json({ items: [], totalPlayers: 0 });
    return url.endsWith("offset=100") ? late.promise : denied();
  });
  const client = createClient();
  await client.signIn({ identifier: "one", password: "test" });
  const pending = client.leaderboard(100);
  await Promise.all([client.leaderboard(0), client.leaderboard(50)]);
  late.resolve(denied());
  expect(await pending).toEqual({ items: [], totalPlayers: 0 });
  expect(rotations).toBe(1);
});

it("handles malformed upstream validation details without throwing a TypeError", async () => {
  vi.stubGlobal("fetch", async () => Response.json({ error: { details: [null, { path: 1 }] } }, { status: 400 }));
  await expect(createClient().refresh()).rejects.toMatchObject({ status: 400, message: "Request failed (400)" });
});

it("does not loop on a second unauthorized response", async () => {
  const fetcher = vi.fn().mockResolvedValueOnce(session("old")).mockResolvedValueOnce(denied())
    .mockResolvedValueOnce(session("new")).mockResolvedValueOnce(denied());
  vi.stubGlobal("fetch", fetcher);
  const client = createClient();
  await client.refresh();
  await expect(client.leaderboard(0)).rejects.toMatchObject({ status: 401 });
  expect(fetcher).toHaveBeenCalledTimes(4);
});
