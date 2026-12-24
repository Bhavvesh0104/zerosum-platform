type PagesContext = { request: Request; env: { API_ORIGIN?: string; PROXY_SHARED_SECRET?: string } };

function stripHopHeaders(headers: Headers) {
  const nominated = headers.get("connection")?.split(",") ?? [];
  for (const name of [...nominated, "connection", "keep-alive", "proxy-authenticate",
    "proxy-authorization", "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade"]) {
    if (name.trim()) headers.delete(name.trim());
  }
}

export async function proxy({ request, env }: PagesContext): Promise<Response> {
  try {
    const incoming = new URL(request.url);
    const origin = env.API_ORIGIN?.trim();
    if (!origin || !/^https:\/\/[^/?#@\\\s]+\/?$/i.test(origin)) throw new Error("Invalid origin");
    const target = new URL(origin);
    if (target.hostname === incoming.hostname) throw new Error("Recursive origin");
    target.pathname = incoming.pathname;
    target.search = incoming.search;
    const headers = new Headers(request.headers);
    stripHopHeaders(headers);
    headers.delete("host");
    headers.delete("cf-connecting-ip");
    headers.delete("x-zerosum-proxy-secret");
    headers.delete("x-zerosum-client-ip");
    const ip = request.headers.get("cf-connecting-ip")?.trim();
    const secret = env.PROXY_SHARED_SECRET?.trim();
    if (secret && ip) {
      headers.set("x-zerosum-proxy-secret", secret);
      headers.set("x-zerosum-client-ip", ip);
    }
    const upstream = await fetch(target, {
      method: request.method, headers, body: request.body, redirect: "manual",
    });
    if (upstream.status === 502) {
      await upstream.body?.cancel();
      throw new Error("Bad gateway");
    }
    const response = new Response(upstream.body, upstream);
    stripHopHeaders(response.headers);
    return response;
  } catch {
    return Response.json({ error: { code: "BAD_GATEWAY", message: "API unavailable" } },
      { status: 502, headers: { "Cache-Control": "no-store" } });
  }
}
