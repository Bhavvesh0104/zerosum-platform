import { z } from "zod";

const postgres = z.url({ protocol: /^postgres(ql)?$/ }).refine(url => !!new URL(url).hostname);
const secret = z.string().trim().min(32);
const config = z.object({
  HOST: z.string().trim().min(1).default("127.0.0.1"),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
  DATABASE_URL: postgres,
  DATABASE_DIRECT_URL: z.preprocess(value => value === "" ? undefined : value, postgres.optional()),
  REDIS_URL: z.url({ protocol: /^rediss?$/ }).refine(url => !!new URL(url).hostname),
  JWT_SECRET: secret,
  JWT_ACCESS_TTL_SEC: z.coerce.number().int().positive().max(86400).default(900),
  REFRESH_TTL_DAYS: z.coerce.number().int().positive().max(365).default(7),
  HMAC_SECRET: secret,
  CORS_ORIGIN: z.url({ protocol: /^https?$/ }).refine(url => new URL(url).origin === url && !url.includes("*")),
  COOKIE_SAME_SITE: z.enum(["strict", "lax", "none"]).default("lax"),
});

const parsed = config.safeParse(process.env);
if (!parsed.success) {
  throw new Error("Invalid environment variables: " + parsed.error.issues.map(i => i.path.join(".")).join(", "));
}
export const env = parsed.data;
