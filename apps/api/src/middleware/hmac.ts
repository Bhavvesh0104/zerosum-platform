import { createHmac, timingSafeEqual } from "node:crypto";
import type { FastifyRequest } from "fastify";
import { env } from "../env.js";
import { ApiError } from "./errors.js";

export async function verifyHmac(req: FastifyRequest) {
  const timestamp = req.headers["x-zerosum-timestamp"];
  const signature = req.headers["x-zerosum-signature"];
  const denied = new ApiError(401, "UNAUTHORIZED", "Invalid server signature");
  if (req.headers.authorization !== undefined || !Buffer.isBuffer(req.body)
    || typeof timestamp !== "string" || !/^\d+$/.test(timestamp)
    || Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp)) > 300
    || typeof signature !== "string" || !/^[a-f0-9]{64}$/i.test(signature)) throw denied;

  const expected = createHmac("sha256", env.HMAC_SECRET).update(timestamp + ".").update(req.body).digest();
  const provided = Buffer.from(signature, "hex");
  if (provided.length !== expected.length || !timingSafeEqual(expected, provided)) throw denied;
}
