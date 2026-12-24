import crypto from "k6/crypto";
import http from "k6/http";
import { check } from "k6";
import { base, options as defaults } from "./common.js";
export { handleSummary } from "./common.js";

export const options = { ...defaults, vus: 20 };
const id = n => "00000000-0000-4000-8000-" + n.toString(16).padStart(12, "0");

export default function () {
  const n = (__VU - 1 + __ITER * options.vus) % 25000;
  const winnerId = id(n + 1);
  const loserId = id(n + 25001);
  const body = JSON.stringify({
    result: "win", winnerId, loserId, winnerScore: 2, loserScore: 1,
    durationSec: 480, mapName: "L_Eden", aborted: false,
    playerStats: [
      { playerId: winnerId, kills: 12, deaths: 10, headshots: 4 },
      { playerId: loserId, kills: 10, deaths: 12, headshots: 2 },
    ],
  });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = crypto.hmac("sha256", __ENV.HMAC_SECRET, timestamp + "." + body, "hex");
  const res = http.post(base + "/matches", body, {
    redirects: 0,
    headers: {
      "Content-Type": "application/json", "X-ZeroSum-Timestamp": timestamp,
      "X-ZeroSum-Signature": signature, "Idempotency-Key": "load-" + Date.now() + "-" + __VU + "-" + __ITER,
    },
  });
  check(res, { "created match": r => r.status === 201 });
}
