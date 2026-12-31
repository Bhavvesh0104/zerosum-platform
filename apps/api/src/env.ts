import { z } from "zod";

const postgres = z.url({ protocol: /^postgres(ql)?$/ }).refine(url => !!new URL(url).hostname);
const secret = z.string().trim().min(32);
const optional = (schema: z.ZodType<string>) => z.preprocess(value => value === "" ? undefined : value, schema.optional());
// Older deployments may still set 30000. Keep both disconnect limits at most 15 seconds.
const disconnectMs = z.coerce.number().int().positive().default(15000).transform(ms => Math.min(ms, 15000));
export const clientVersion = z.string().regex(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/)
  .refine(value => value.split(".").every(part => Number.isSafeInteger(Number(part))));
export function meetsMinimum(version: string, minimum: string) {
  const required = minimum.split(".").map(Number);
  for (const [i, part] of version.split(".").entries()) {
    const difference = Number(part) - required[i]!;
    if (difference !== 0) return difference > 0;
  }
  return true;
}

const minimumSupportedVersion = "0.1.3";
const config = z.object({
  MIN_CLIENT_VERSION: clientVersion.default(minimumSupportedVersion)
    .transform(version => meetsMinimum(version, minimumSupportedVersion) ? version : minimumSupportedVersion),
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(5).default(0),
  PROXY_SHARED_SECRET: z.preprocess(value => value === "" ? undefined : value, secret.optional()),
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
  OIDC_ISSUER: optional(z.url({ protocol: /^https?$/ }).refine(v => URL.parse(v)?.origin === v && !v.includes("*"))),
  OIDC_AUDIENCE: optional(z.string().regex(/^[\w.:-]{1,128}$/)),
  OIDC_PRIVATE_KEY: optional(z.string().trim().min(1)),
  BREVO_API_KEY: optional(z.string().trim().min(1)),
  BREVO_SENDER_EMAIL: optional(z.email()),
  REPORT_FORFEIT_GRACE_MS: disconnectMs,
  QUEUE_HEARTBEAT_TTL_MS: disconnectMs,
  ENABLE_BENCHMARK_ROUTES: z.enum(["true", "false"]).default("false").transform(v => v === "true"),
  CORS_ORIGIN: z.url({ protocol: /^https?$/ }).refine(url => new URL(url).origin === url && !url.includes("*")),
  COOKIE_SAME_SITE: z.enum(["strict", "lax", "none"]).default("lax"),
});

export function parseEnv(input: NodeJS.ProcessEnv) {
  const parsed = config.safeParse(input);
  if (!parsed.success) {
    throw new Error("Invalid environment variables: " + parsed.error.issues.map(i => i.path.join(".")).join(", "));
  }
  const values = parsed.data;
  if (values.NODE_ENV !== "production") return values;
  if (!values.OIDC_ISSUER?.startsWith("https://") || !values.OIDC_AUDIENCE || !values.OIDC_PRIVATE_KEY) {
    throw new Error("Production requires HTTPS OIDC_ISSUER, OIDC_AUDIENCE and OIDC_PRIVATE_KEY");
  }
  if (!values.BREVO_API_KEY || !values.BREVO_SENDER_EMAIL) {
    throw new Error("Production requires BREVO_API_KEY and BREVO_SENDER_EMAIL");
  }
  return values;
}
export const env = parseEnv(process.env);
export const benchmarkEnabled = env.ENABLE_BENCHMARK_ROUTES && env.NODE_ENV !== "production";
if (benchmarkEnabled) {
  const pg = new URL(env.DATABASE_URL);
  const cache = new URL(env.REDIS_URL);
  if (!["localhost", "127.0.0.1", "postgres"].includes(pg.hostname) || pg.pathname !== "/zerosum_benchmark"
    || !["localhost", "127.0.0.1", "valkey"].includes(cache.hostname) || cache.pathname !== "/14"
    || pg.search || cache.search) throw new Error("Benchmark routes require isolated local stores");
}
