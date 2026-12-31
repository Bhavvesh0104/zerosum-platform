import { expect, it } from "vitest";
import { onRequestGet } from "../functions/media/ranked-showcase";

function serve(range: string) {
  return onRequestGet({
    request: new Request("https://example.org/media/ranked-showcase?v=cf43c0f5", { headers: { Range: range } }),
    env: { ASSETS: { fetch: async (url) => {
      expect(url).toBe("https://example.org/media/Ranked_Match_Showcase.mp4?v=cf43c0f5");
      return new Response("0123456789", { headers: { "Content-Length": "10" } });
    } } },
  });
}

it.each([
  ["bytes=0-", "0-9", "0123456789"],
  ["bytes=0-1", "0-1", "01"],
  ["bytes=4-6", "4-6", "456"],
  ["bytes=7-", "7-9", "789"],
  ["bytes=-2", "8-9", "89"],
  ["bytes=9-30", "9-9", "9"],
])("serves showcase range %s", async (range, bounds, content) => {
  const response = await serve(range);
  expect(response.status).toBe(206);
  expect(response.headers.get("Content-Range")).toBe(`bytes ${bounds}/10`);
  expect(response.headers.get("Content-Length")).toBe(String(content.length));
  expect(await response.text()).toBe(content);
});

it("rejects seeks past the end", async () => {
  const response = await serve("bytes=10-");
  expect(response.status).toBe(416);
  expect(response.headers.get("Content-Range")).toBe("bytes */10");
});

it("advertises seeking on a full response", async () => {
  const response = await serve("");
  expect(response.status).toBe(200);
  expect(response.headers.get("Accept-Ranges")).toBe("bytes");
  expect(await response.text()).toBe("0123456789");
});
