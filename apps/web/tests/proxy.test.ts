import { afterEach, expect, it, vi } from "vitest";
import { onRequest as api } from "../functions/api/[[path]]";
import { onRequest as health } from "../functions/health/[[path]]";

afterEach(() => vi.unstubAllGlobals());

const env = { API_ORIGIN: "https://api.example.org" };

it("streams a POST to the configured host and preserves independent cookies", async () => {
  const headers = {
    authorization: "Bearer test", cookie: "a=1", "content-type": "application/json",
    "x-request-id": "abc", origin: "https://web.example.org",
  };
  const cookies = ["a=2; HttpOnly; Secure; SameSite=Lax", "b=3; Expires=Fri, 01 Jan 2038 00:00:00 GMT"];
  const upstream = new Response("ok", { status: 201 });
  cookies.forEach(cookie => upstream.headers.append("Set-Cookie", cookie));
  const request = new Request("https://web.example.org/api/v1/auth/login?q=a%2Bb", {
    headers, method: "POST", body: "{}",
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
  expect(response.status).toBe(201);
  expect(response.headers.getSetCookie()).toEqual(cookies);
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
