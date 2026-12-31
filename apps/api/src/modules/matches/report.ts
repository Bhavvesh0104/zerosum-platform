import type { FastifyBaseLogger } from "fastify";
import { env } from "../../env.js";
import { redis } from "../../lib/redis.js";
import { ApiError } from "../../middleware/errors.js";
import { commitMatchResult, findMatch } from "./commit.js";
import type { Summary } from "./summary.js";

// Only remove the pointers owned by this ticket. A retry may arrive during a later match.
const release = `
local function release(t)
  for _, id in ipairs({t.host_id, t.client_id}) do
    local key = "player:active_match:" .. id
    if redis.call("GET", key) == t.matchId then redis.call("DEL", key) end
  end
end
`;

// Freeze the decision before leaving Redis so a late peer cannot race a host
// forfeit. A retry can finish the same decision if the API dies before COMMIT.
const submit = release + `
local raw = redis.call("GET", KEYS[1])
if not raw then return "lookup" end
local t = cjson.decode(raw)
local id = ARGV[1]
if id ~= t.host_id and id ~= t.client_id then return "denied" end
if t.status == "completed" then return "lookup" end
if t.status == "disputed" then return "disputed" end
if t.matchId ~= ARGV[4] or t.host_id == t.client_id then return "invalid" end
if redis.call("GET", "player:active_match:" .. t.host_id) ~= t.matchId
    or redis.call("GET", "player:active_match:" .. t.client_id) ~= t.matchId then
  if t.decision then return "lookup" end
  return "invalid"
end
if t.decision then return cjson.encode(t.decision) end
if t.status ~= "ready" or not t.eosJoinCode then return "invalid" end

local report = cjson.decode(ARGV[2])
local a, b = report.playerStats[1].playerId, report.playerStats[2].playerId
if not ((a == t.host_id and b == t.client_id) or (b == t.host_id and a == t.client_id))
  or report.mapName ~= t.mapName then return "invalid" end

local function dispute()
  t.status = "disputed"
  redis.call("SET", KEYS[1], cjson.encode(t), "KEEPTTL")
  release(t)
  return "disputed"
end
-- Never let loss of the immutable first payload reopen voting.
if t.reporting and redis.call("EXISTS", KEYS[2]) == 0 then return dispute() end
local clock = redis.call("TIME")
local now = clock[1]*1000 + math.floor(clock[2]/1000)
report.submittedAtMs = now
local first = redis.call("HSETNX", KEYS[2], id, cjson.encode(report))
if not t.reporting then
  t.reporting = true
  redis.call("SET", KEYS[1], cjson.encode(t), "EX", 300)
  redis.call("EXPIRE", KEYS[2], 300)
  redis.call("EXPIRE", "player:active_match:" .. t.host_id, 300)
  redis.call("EXPIRE", "player:active_match:" .. t.client_id, 300)
end
local hostRaw = redis.call("HGET", KEYS[2], t.host_id)
local clientRaw = redis.call("HGET", KEYS[2], t.client_id)
if not hostRaw then
  if now - cjson.decode(clientRaw).submittedAtMs < tonumber(ARGV[3]) then return "waiting" end
  return dispute()
end
local host = cjson.decode(hostRaw)
if clientRaw then
  local client = cjson.decode(clientRaw)
  if host.result ~= client.result or host.winnerId ~= client.winnerId or
     host.winnerScore ~= client.winnerScore or host.loserScore ~= client.loserScore then
    return dispute()
  end
elseif first == 1 or id ~= t.host_id or now-host.submittedAtMs < tonumber(ARGV[3]) then
  return "waiting"
elseif host.result == "draw" then
  return dispute()
end
t.status = "finalizing"
-- Missing confirmation must never turn the host's own recorded loss into a victory.
local conceded = host.winnerId == t.client_id
t.decision = {host=host, forfeit=not clientRaw and not conceded, hostId=t.host_id, clientId=t.client_id}
redis.call("SET", KEYS[1], cjson.encode(t), "KEEPTTL")
return cjson.encode(t.decision)
`;

const complete = release + `
local raw = redis.call("GET", KEYS[1])
if not raw then return 0 end
local t = cjson.decode(raw)
t.status, t.decision = "completed", nil
redis.call("SET", KEYS[1], cjson.encode(t), "KEEPTTL")
release(t)
return 1
`;

const forbidden = () => new ApiError(403, "FORBIDDEN", "Not a match participant");
export async function reportMatch(matchId: string, id: string, summary: Summary, log: FastifyBaseLogger) {
  const ticket = "match:ticket:" + matchId;
  const graceWindowMs = env.REPORT_FORFEIT_GRACE_MS;
  const response = await redis.eval(submit, 2, ticket, "match:report:" + matchId,
    id, JSON.stringify(summary), graceWindowMs, matchId);
  const disputed = { code: 409, body: { status: "disputed" } };
  if (response === "denied") throw forbidden();
  if (response === "invalid") throw new ApiError(400, "VALIDATION", "Report does not match ticket");
  if (response === "waiting") return { code: 202, body: { status: "awaiting_peer", graceWindowMs } };
  if (response === "disputed") {
    log.warn("Disputed ranked match");
    return disputed;
  }
  if (response === "lookup") {
    const match = await findMatch(matchId);
    if (!match) throw new ApiError(404, "NOT_FOUND", "Unknown match");
    if (match.playerAId !== id && match.playerBId !== id) throw forbidden();
    return { code: 200, body: match };
  }

  const decision: {
    host: Summary; forfeit: boolean; hostId: string; clientId: string;
  } = JSON.parse(String(response));
  const { host, forfeit, hostId, clientId } = decision;
  const result = await commitMatchResult(matchId, forfeit ? {
    ...host, result: "forfeit", winnerId: hostId, loserId: clientId,
    metadata: { forfeitReason: "opponent_no_report" },
  } : host, log);
  await redis.eval(complete, 1, ticket).catch(() => log.warn("Ticket cleanup failed"));
  return { code: result.created ? 201 : 200, body: result.match };
}
