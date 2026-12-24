import { pipeline } from "node:stream/promises";
import argon2 from "argon2";
import { randomBytes } from "node:crypto";
import { Client } from "pg";
import copy from "pg-copy-streams";
import { env } from "../src/env.js";

export function checkLocal(benchmark: boolean) {
  const db = new URL(env.DATABASE_URL);
  const cache = new URL(env.REDIS_URL);
  if (env.NODE_ENV === "production" || db.search || cache.search || db.hash || cache.hash
    || !["localhost", "127.0.0.1", "postgres"].includes(db.hostname)
    || !["localhost", "127.0.0.1", "valkey"].includes(cache.hostname)
    || db.pathname !== (benchmark ? "/zerosum_benchmark" : "/zerosum")
    || !(benchmark ? cache.pathname === "/14" : ["", "/", "/0"].includes(cache.pathname))) {
    throw new Error("Use local Docker URLs with zerosum_benchmark + DB 14 or zerosum + DB 0 for dev");
  }
}

export async function localClient() {
  const client = new Client({ connectionString: env.DATABASE_URL });
  await client.connect();
  return client;
}

export function copyRows(client: Client, columns: string, rows: Iterable<string>) {
  return pipeline(rows, client.query(copy.from("COPY " + columns + " FROM STDIN")));
}

export function disabledPassword() {
  return argon2.hash(randomBytes(32), { memoryCost: 19456, timeCost: 2, parallelism: 1 });
}
