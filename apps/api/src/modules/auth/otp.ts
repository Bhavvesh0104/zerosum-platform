import { createHmac, randomInt } from "node:crypto";
import { z } from "zod";
import { env } from "../../env.js";
import { redis } from "../../lib/redis.js";
import { ApiError } from "../../middleware/errors.js";
import type { Mailer, Purpose } from "./mail.js";

type Account = { id: string; email: string; passwordHash: string; email2faEnabled: boolean };
export const code = z.string().regex(/^\d{6}$/);
export const invalidCode = () => new ApiError(401, "INVALID_CODE", "Invalid or expired verification code");
const hash = (...parts: string[]) => createHmac("sha256", env.JWT_SECRET)
  .update(JSON.stringify(["zerosum-otp-v1", ...parts])).digest("hex");
export const binding = (p: Account) => hash(p.id, p.passwordHash, String(p.email2faEnabled));
const keyFor = (purpose: Purpose, subject: string) => "otp:" + purpose + ":" + hash(subject);

const increment = `
local n = redis.call("INCR", KEYS[1])
if n == 1 then redis.call("EXPIRE", KEYS[1], ARGV[1]) end
return n
`;

export async function sendCode(mail: Mailer, purpose: Purpose, subject: string, player: Account) {
  const limit = "mail:" + purpose + ":" + hash(player.email);
  if (Number(await redis.eval(increment, 1, limit, 900)) > 3) {
    throw new ApiError(429, "RATE_LIMIT", "Too many requests");
  }
  if (Number(await redis.eval(increment, 1, "mail:budget", 86400)) > 300) {
    throw new ApiError(503, "MAIL_UNAVAILABLE", "Email temporarily unavailable");
  }
  const key = keyFor(purpose, subject);
  const value = randomInt(1000000).toString().padStart(6, "0");
  const digest = hash(key, value);
  const result = await redis.multi()
    .hset(key, { digest, playerId: player.id, binding: binding(player), attempts: 0 })
    .expire(key, 600).exec();
  if (!result || result.some(([error]) => error)) throw new Error("Challenge storage failed");
  try {
    await mail({ email: player.email, purpose, code: value });
  } catch {
    // A later resend may have replaced this challenge while the provider was unavailable.
    await redis.eval(`if redis.call("HGET", KEYS[1], "digest") == ARGV[1] then
      redis.call("DEL", KEYS[1]) end`, 1, key, digest);
    throw new ApiError(503, "MAIL_UNAVAILABLE", "Email temporarily unavailable");
  }
}

const consume = `
local key = KEYS[1]
local digest = redis.call("HGET", key, "digest")
if not digest then return nil end
if digest ~= ARGV[1] then
  if redis.call("HINCRBY", key, "attempts", 1) >= 5 then redis.call("DEL", key) end
  return nil
end
local result = redis.call("HMGET", key, "playerId", "binding")
redis.call("DEL", key)
return result
`;

export async function verifyCode(purpose: Purpose, subject: string, value: string) {
  const key = keyFor(purpose, subject);
  const result = await redis.eval(consume, 1, key, hash(key, value));
  if (!Array.isArray(result) || result.length !== 2) throw invalidCode();
  return { id: result[0] as string, binding: result[1] as string };
}
