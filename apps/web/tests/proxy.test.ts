import { afterEach, expect, it, vi } from "vitest";
import { onRequest as api } from "../functions/api/[[path]]";
import { onRequest as health } from "../functions/health/[[path]]";

afterEach(() => vi.unstubAllGlobals());

const env = { API_ORIGIN: "https://api.example.org" };

it.each([
  { configured: true, ip: "2001:db8::7", forward: true },
  { configured: false, ip: "203.0.113.7", forward: false },
  { configured: true, ip: "  ", forward: false },
])("replaces spoofed forwarding headers only with a secret and visitor IP ($configured, $ip)",
  async ({ configured, ip, forward }) => {
    const secret = configured ? crypto.randomUUID() : undefined;
    const request = new Request("https://web.test/api/v1/leaderboard", { headers: {
      "cf-connecting-ip": ip, "x-zerosum-proxy-secret": "forged", "x-zerosum-client-ip": "192.0.2.8",
    } });
    const fetcher = vi.fn(async (_url: URL, _init: RequestInit) => new Response("ok"));
    vi.stubGlobal("fetch", fetcher);
    await api({ request, env: { ...env, PROXY_SHARED_SECRET: secret } });
    const headers = new Headers(fetcher.mock.calls[0]![1].headers);
    expect(headers.has("cf-connecting-ip")).toBe(false);
    expect(headers.get("x-zerosum-proxy-secret")).toBe(forward ? secret : null);
    expect(headers.get("x-zerosum-client-ip")).toBe(forward ? ip : null);
  });

it("streams a POST to the configured host and preserves independent cookies", async () => {
  const headers = {
    authorization: "Bearer test", cookie: "a=1", "content-type": "application/json",
    "x-request-id": "abc", origin: "https://web.example.org",
  };
  const cookies = ["a=2; HttpOnly; Secure; SameSite=Lax", "b=3; Expires=Fri, 01 Jan 2038 00:00:00 GMT"];
  const upstream = new Response("ok", { status: 201 });
  upstream.headers.set("connection", "x-private");
  upstream.headers.set("x-private", "hidden");
  upstream.headers.set("keep-alive", "timeout=5");
  cookies.forEach(cookie => upstream.headers.append("Set-Cookie", cookie));
  const request = new Request("https://web.example.org/api/v1/auth/login?q=a%2Bb", {
    headers: { ...headers, connection: "X-Hop", "x-hop": "test", "proxy-authorization": "private" }, method: "POST", body: "{}",
  });
  const fetcher = vi.fn(async (_url: URL, _init: RequestInit) => upstream);
  vi.stubGlobal("fetch", fetcher);
  const response = await api({ request, env });
  const [url, init] = fetcher.mock.calls[0]!;
  expect(url.href).toBe(env.API_ORIGIN + "/api/v1/auth/login?q=a%2Bb");
  expect(init.method).toBe("POST");
  expect(init.redirect).toBe("manual");
  expect(await new Response(init.body).text()).toBe("{}");
  for (const [key, value] of Object.entries(headers)) expect(new Headers(init.headers).get(key)).toBe(value);
  for (const key of ["connection", "x-hop", "proxy-authorization"]) expect(new Headers(init.headers).has(key)).toBe(false);
  for (const key of ["connection", "x-private", "keep-alive"]) expect(response.headers.has(key)).toBe(false);
  expect(response.status).toBe(201);
  expect(response.headers.getSetCookie()).toEqual(cookies);
});

it("replaces upstream 502 headers and body", async () => {
  vi.stubGlobal("fetch", async () => new Response("internal stack", {
    status: 502, headers: { "set-cookie": "private=1", "x-debug": "internal" },
  }));
  const response = await api({ request: new Request("https://web.test/api/v1/leaderboard"), env });
  expect(response.status).toBe(502);
  expect(response.headers.has("x-debug")).toBe(false);
  expect(response.headers.has("set-cookie")).toBe(false);
  expect(await response.json()).toEqual({ error: { code: "BAD_GATEWAY", message: "API unavailable" } });
});

it.each([undefined, "http://api.test", "https://api.test/path", "https://web.test", "https://a@api.test"])(
  "rejects invalid origin %s without forwarding", async API_ORIGIN => {
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    const response = await health({ request: new Request("https://web.test/health/ready"), env: { API_ORIGIN } });
    expect(response.status).toBe(502);
    expect(fetcher).not.toHaveBeenCalled();
  });

it("returns JSON without internal details on network failure", async () => {
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("internal")));
  const response = await health({ request: new Request("https://web.test/health/ready"), env });
  expect(response.status).toBe(502);
  expect(await response.json()).toEqual({ error: { code: "BAD_GATEWAY", message: "API unavailable" } });
});
