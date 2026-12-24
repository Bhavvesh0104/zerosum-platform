type PagesContext = { request: Request; env: { API_ORIGIN?: string } };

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
    headers.delete("host");
    const upstream = await fetch(target, {
      method: request.method, headers, body: request.body, redirect: "manual",
    });
    // Pass through the original header list, including each distinct Set-Cookie.
    return upstream;
  } catch {
    return Response.json({ error: { code: "BAD_GATEWAY", message: "API unavailable" } },
      { status: 502, headers: { "Cache-Control": "no-store" } });
  }
}
