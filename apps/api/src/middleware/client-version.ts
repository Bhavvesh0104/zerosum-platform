import type { FastifyReply, FastifyRequest } from "fastify";
import { clientVersion, env } from "../env.js";

export function meetsMinimum(version: string, minimum: string) {
  const required = minimum.split(".").map(Number);
  for (const [i, part] of version.split(".").entries()) {
    const difference = Number(part) - required[i]!;
    if (difference !== 0) return difference > 0;
  }
  return true;
}

export async function requireClientVersion(req: FastifyRequest, reply: FastifyReply) {
  const version = clientVersion.safeParse(req.headers["x-client-version"]);
  const minClientVersion = env.MIN_CLIENT_VERSION;
  if (version.success && meetsMinimum(version.data, minClientVersion)) return;

  return reply.header("Cache-Control", "no-store").code(426).send({ error: {
    code: "CLIENT_UPDATE_REQUIRED",
    message: "Update ZeroSum to version " + minClientVersion + " or later to play.",
    minClientVersion,
    downloadUrl: "https://zerosum-platform.pages.dev/",
    requestId: req.id,
  } });
}
