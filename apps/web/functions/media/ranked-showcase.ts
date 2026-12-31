type Context = {
  request: Request;
  env: { ASSETS: { fetch(url: string): Promise<Response> } };
};

// Pages can return the entire static MP4 even when the player requests a byte range.
export async function onRequestGet({ request, env }: Context) {
  const url = new URL(request.url);
  url.pathname = "/media/Ranked_Match_Showcase.mp4";
  const asset = await env.ASSETS.fetch(url.href);
  if (asset.status !== 200 || !asset.body) return asset;
  const buffered = asset.headers.has("Content-Length") ? null : await asset.blob();
  const size = buffered?.size ?? Number(asset.headers.get("Content-Length"));

  const headers = new Headers(asset.headers);
  headers.set("Accept-Ranges", "bytes");
  const range = /^bytes=(\d*)-(\d*)$/i.exec(request.headers.get("Range") ?? "");
  const validator = request.headers.get("If-Range");
  if (!range || (!range[1] && !range[2]) ||
      (validator && validator !== headers.get("ETag") && validator !== headers.get("Last-Modified"))) {
    return new Response(buffered ?? asset.body, { headers });
  }

  const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
  const end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
  if (start > end) {
    if (!buffered) await asset.body.cancel();
    return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${size}` } });
  }

  headers.set("Content-Range", `bytes ${start}-${end}/${size}`);
  headers.set("Content-Length", String(end - start + 1));
  // Stream the normal initial bytes=0- request without buffering the video.
  const body = start === 0 && end === size - 1
    ? buffered ?? asset.body
    : (buffered ?? await asset.blob()).slice(start, end + 1);
  return new Response(body, { status: 206, headers });
}
