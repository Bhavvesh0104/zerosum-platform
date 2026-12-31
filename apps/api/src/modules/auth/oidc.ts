import { createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { calculateJwkThumbprint, SignJWT } from "jose";
import { db } from "../../db/client.js";
import { players } from "../../db/schema.js";
import { env } from "../../env.js";
import { ApiError } from "../../middleware/errors.js";
import { authenticate } from "./tokens.js";

const issuer = env.OIDC_ISSUER ?? "http://localhost:" + env.PORT;
const audience = env.OIDC_AUDIENCE ?? "zerosum-eos";
const expiresIn = 300;

export function signingKey({ OIDC_PRIVATE_KEY, NODE_ENV }: typeof env) {
  if (!OIDC_PRIVATE_KEY && NODE_ENV !== "production") {
    return generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
  }
  try {
    const key = createPrivateKey(OIDC_PRIVATE_KEY!.replace(/\\n/g, "\n"));
    if (key.asymmetricKeyType === "rsa" && (key.asymmetricKeyDetails?.modulusLength ?? 0) >= 2048) return key;
  } catch {
    // Do not attach parser errors or input to startup logs.
  }
  throw new Error("OIDC_PRIVATE_KEY must be a PEM RSA private key of at least 2048 bits");
}

const key = signingKey(env);
const publicKey = createPublicKey(key).export({ format: "jwk" });
const kid = await calculateJwkThumbprint(publicKey);

export async function discoveryRoutes(app: FastifyInstance) {
  app.get("/.well-known/openid-configuration", async () => ({
    issuer, jwks_uri: issuer + "/.well-known/jwks.json",
    subject_types_supported: ["public"], id_token_signing_alg_values_supported: ["RS256"],
    claims_supported: ["iss", "sub", "aud", "iat", "exp", "jti", "name", "guest"],
  }));
  app.get("/.well-known/jwks.json", async (_req, reply) => {
    reply.header("Cache-Control", "public, max-age=300");
    return { keys: [{ ...publicKey, kid, alg: "RS256", use: "sig" }] };
  });
}

async function token(subject: string, name: string, guest: boolean) {
  const now = Math.floor(Date.now() / 1000);
  const idToken = await new SignJWT({ name, guest })
    .setProtectedHeader({ alg: "RS256", kid, typ: "JWT" })
    .setIssuer(issuer).setAudience(audience).setSubject(subject).setJti(randomUUID())
    .setIssuedAt(now).setExpirationTime(now + expiresIn).sign(key);
  return { idToken, expiresIn };
}

export async function oidcRoutes(app: FastifyInstance) {
  app.post("/token", { config: { rateLimit: { max: 10, timeWindow: 60000 } } }, async req => {
    const id = await authenticate(req.headers.authorization, true);
    const [player] = await db.select({ name: players.username }).from(players).where(eq(players.id, id));
    if (!player) throw new ApiError(401, "UNAUTHORIZED", "Unknown account");
    return token(id, player.name, false);
  });
  app.post("/guest", { config: { rateLimit: { max: 5, timeWindow: 60000 } } }, async () => {
    const id = randomUUID();
    return token("guest-" + id, "Guest-" + id.slice(0, 8), true);
  });
}
