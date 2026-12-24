import http from "k6/http";
import { check } from "k6";

export const base = "http://127.0.0.1:39017/api/v1";
export const options = {
  vus: 100, duration: "30s",
  thresholds: { http_req_failed: ["rate==0"], checks: ["rate==1"] },
  summaryTrendStats: ["avg", "p(95)"],
};

export function read(path) {
  const res = http.get(base + path + "?limit=50&offset=0", { redirects: 0 });
  check(res, { "50 ranked players": r => r.status === 200 && r.json("items.#") === 50 });
}

export function handleSummary(data) {
  const metrics = data.metrics;
  return { stdout: JSON.stringify({
    requests: metrics.http_reqs.values.count,
    reqPerSec: metrics.http_reqs.values.rate,
    p95ms: metrics.http_req_duration.values["p(95)"],
    failures: metrics.http_req_failed.values.rate,
    checks: metrics.checks?.values.rate,
  }) + "\n" };
}
