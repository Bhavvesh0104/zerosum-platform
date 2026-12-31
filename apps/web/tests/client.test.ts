import { afterEach, expect, it, vi } from "vitest";
import { createClient } from "../src/api";

import { headshotBoard, rankLabel } from "../src/Leaderboard";

it("labels unranked standings and numbered ranks", () => {
  expect(rankLabel(null)).toBe("Unranked");
  expect(rankLabel(1)).toBe("#1");
});

afterEach(() => vi.unstubAllGlobals());

const session = (accessToken: string) => Response.json({ accessToken, player: { id: "one" } });
const denied = () => new Response(null, { status: 401 });

it("shares a silent restore and treats a missing cookie as signed out", async () => {
  const fetcher = vi.fn(async () => denied());
  vi.stubGlobal("fetch", fetcher);
  const client = createClient();
  await Promise.all([client.refresh(), client.refresh()]);
  expect(fetcher).toHaveBeenCalledExactlyOnceWith("/api/v1/auth/refresh?optional=1", { method: "POST", credentials: "include" });
  expect(client.player()).toBeUndefined();
});

it("rotates once for concurrent and late 401s, retrying with the new JWT", async () => {
  let rotations = 0;
  const late = Promise.withResolvers<Response>();
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (url.endsWith("/login")) return session("old");
    if (url.endsWith("/refresh?optional=1")) {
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

it("keeps an email challenge separate from a session and preserves leading zeros", async () => {
  const fetcher = vi.fn().mockResolvedValueOnce(new Response(null, { status: 204 }))
    .mockResolvedValueOnce(Response.json({ challengeId: "challenge" }, { status: 202 }))
    .mockResolvedValueOnce(session("verified"));
  vi.stubGlobal("fetch", fetcher);
  const client = createClient();
  await client.refresh();
  const id = await client.signIn({ identifier: "one", password: "test" });
  expect(id).toBe("challenge");
  expect(client.player()).toBeUndefined();
  await client.verify(id!, "012345");
  expect(fetcher).toHaveBeenLastCalledWith("/api/v1/auth/login/verify",
    expect.objectContaining({ body: JSON.stringify({ challengeId: id, code: "012345" }) }));
  expect(client.player()?.id).toBe("one");
});

it("requests and confirms a password reset without parsing a 204 body", async () => {
  const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ status: "accepted" }, { status: 202 }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }));
  vi.stubGlobal("fetch", fetcher);
  const client = createClient();
  const email = "one@example.invalid";
  await client.requestReset(email);
  await client.reset(email, "001234", "new password");
  expect(fetcher).toHaveBeenLastCalledWith("/api/v1/auth/password/reset/confirm",
    expect.objectContaining({ body: JSON.stringify({ email, code: "001234", newPassword: "new password" }) }));
});

it("uses the private profile and never replays an invalid 2FA code on refresh", async () => {
  const fetcher = vi.fn().mockResolvedValueOnce(session("token"))
    .mockResolvedValueOnce(Response.json({ email2faEnabled: false }))
    .mockResolvedValueOnce(Response.json({ status: "email_code_required" }, { status: 202 }))
    .mockResolvedValueOnce(Response.json({ error: { code: "INVALID_CODE" } }, { status: 401 }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }));
  vi.stubGlobal("fetch", fetcher);
  const client = createClient();
  await client.refresh();
  expect((await client.account()).email2faEnabled).toBe(false);
  expect(fetcher).toHaveBeenLastCalledWith("/api/v1/players/me",
    expect.objectContaining({ headers: { Authorization: "Bearer token" } }));
  await client.twoFactor(true, { password: "testPass" });
  expect(fetcher).toHaveBeenLastCalledWith("/api/v1/auth/2fa/request",
    expect.objectContaining({ body: JSON.stringify({ enabled: true, password: "testPass" }) }));
  await expect(client.twoFactor(true, { code: "000001" })).rejects.toMatchObject({ status: 401 });
  expect(fetcher).toHaveBeenCalledTimes(4);
  await client.twoFactor(true, { code: "001234" });
  expect(fetcher).toHaveBeenLastCalledWith("/api/v1/auth/2fa/confirm",
    expect.objectContaining({ body: JSON.stringify({ enabled: true, code: "001234" }) }));
});

it("sends the server filters and page offset without losing the session", async () => {
  const fetcher = vi.fn().mockResolvedValueOnce(session("token"))
    .mockResolvedValueOnce(Response.json({ items: [], totalPlayers: 0 }));
  vi.stubGlobal("fetch", fetcher);
  const client = createClient();
  await client.refresh();
  const filters = "sort=winRate&map=L_Eden&weapon=AK103&search=abc";
  await client.leaderboard(50, undefined, filters);
  expect(fetcher).toHaveBeenLastCalledWith("/api/v1/leaderboard?limit=50&offset=50&" + filters,
    expect.objectContaining({ headers: { Authorization: "Bearer token" } }));
});

it("ranks HS percentages across pages, including zero kills and the signed-in standing", async () => {
  const items = Array.from({ length: 50 }, (_, i) => ({ id: String(i), kills: i, headshots: 0 }));
  const currentPlayer = { id: "50", kills: 3, headshots: 2 };
  const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ items, currentPlayer, totalPlayers: 51 }))
    .mockResolvedValueOnce(Response.json({ items: [currentPlayer], totalPlayers: 51 }));
  vi.stubGlobal("fetch", fetcher);
  const signal = new AbortController().signal;
  const result = await headshotBoard(createClient(), "sort=hs&map=L_Eden", signal);
  expect(result.items[0]).toEqual({ ...currentPlayer, rank: 1 });
  expect(result.currentPlayer).toEqual(result.items[0]);
  expect(fetcher).toHaveBeenLastCalledWith("/api/v1/leaderboard?limit=50&offset=50&sort=kd&map=L_Eden",
    expect.objectContaining({ signal }));
});

it("does not show partial HS standings for an oversized pool", async () => {
  vi.stubGlobal("fetch", async () => Response.json({ items: [], totalPlayers: 1001 }));
  await expect(headshotBoard(createClient(), "sort=hs", new AbortController().signal)).rejects.toThrow("1,000");
});

it("skips password login when an in-flight restore succeeds", async () => {
  const restore = Promise.withResolvers<Response>();
  const fetcher = vi.fn().mockReturnValueOnce(restore.promise);
  vi.stubGlobal("fetch", fetcher);
  const client = createClient();
  const pending = client.refresh();
  const login = client.signIn({ identifier: "one", password: "test" });
  restore.resolve(session("restored"));
  await Promise.all([pending, login]);
  expect(client.player()?.id).toBe("one");
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it("keeps fresh 2FA verification when the pending restore finds no session", async () => {
  const restore = Promise.withResolvers<Response>();
  const fetcher = vi.fn().mockReturnValueOnce(restore.promise)
    .mockResolvedValueOnce(Response.json({ challengeId: "fresh" }, { status: 202 }))
    .mockResolvedValueOnce(session("verified"));
  vi.stubGlobal("fetch", fetcher);
  const client = createClient();
  const pending = client.refresh();
  const login = client.signIn({ identifier: "one", password: "test" });
  restore.resolve(new Response(null, { status: 204 }));
  await pending;
  expect(await login).toBe("fresh");
  expect(client.player()).toBeUndefined();
  await client.verify("fresh", "012345");
  expect(client.player()?.id).toBe("one");
  expect(fetcher).toHaveBeenCalledTimes(3);
});

it("does not send login credentials when an overlapping restore fails", async () => {
  const fetcher = vi.fn().mockResolvedValueOnce(new Response(null, { status: 503 }));
  vi.stubGlobal("fetch", fetcher);
  const client = createClient();
  const pending = client.refresh();
  const login = client.signIn({ identifier: "one", password: "test" });
  await Promise.all([expect(pending).rejects.toMatchObject({ status: 503 }),
    expect(login).rejects.toMatchObject({ status: 503 })]);
  expect(fetcher).toHaveBeenCalledTimes(1);
});
