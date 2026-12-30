// Redis time keeps heartbeats and queue age consistent across API replicas.
const readyLease = `
local function renew(ticketKey, t)
  local clock = redis.call("TIME")
  local now = clock[1]*1000 + math.floor(clock[2]/1000)
  t.readyUntilMs = t.readyUntilMs or now + 660000
  local expires = math.min(now + 600000, t.readyUntilMs)
  local raw = cjson.encode(t)
  redis.call("SET", ticketKey, raw, "PXAT", expires)
  redis.call("PEXPIREAT", "player:active_match:" .. t.host_id, expires)
  redis.call("PEXPIREAT", "player:active_match:" .. t.client_id, expires)
  return raw
end
`;

export const queueScript = readyLease + `
local queue, meta = KEYS[1], KEYS[2]
local id, action, matchId = ARGV[1], ARGV[2], ARGV[3]
local ttl = tonumber(ARGV[4])
local function active(player) return "player:active_match:" .. player end
local function retire(player, guid)
  if guid and guid ~= "" then
    redis.call("SET", "queue:cancelled:" .. player .. ":" .. guid, "1", "EX", 120)
  end
end
local function remove(player)
  redis.call("ZREM", queue, player)
  redis.call("HDEL", meta, player)
end
local attempt = ARGV[9]
local idle = '{"status":"idle","waitSec":0}'
if action == "leave" and attempt == "" then
  remove(id)
  return idle
end
if action == "leave" then
  -- A timed-out join may still be waiting on Postgres when cancellation arrives.
  retire(id, attempt)
  local raw = redis.call("HGET", meta, id)
  if raw and cjson.decode(raw).attempt ~= attempt then return '{"status":"blocked"}' end
  remove(id)
end

local function participant(p, pid)
  return type(p) == "table" and type(pid) == "string" and p.id == pid
    and type(p.username) == "string" and p.username:find("%S") and type(p.eloRating) == "number"
end
local function supported(t)
  if not participant(t.host, t.host_id) or not participant(t.client, t.client_id) then return false end
  if t.status == "ready" and (type(t.eosJoinCode) ~= "string" or #t.eosJoinCode ~= 6
      or t.eosJoinCode:find("[^A-Z0-9]")) then return false end
  if t.readyUntilMs ~= nil and type(t.readyUntilMs) ~= "number" then return false end
  local rules = cjson.decode(ARGV[8])
  if type(t.rules) ~= "table" or t.rules.killLimit ~= rules.killLimit or t.rules.timeLimitSec ~= rules.timeLimitSec
      or t.rules.roundsToWin ~= rules.roundsToWin or t.rules.maxRounds ~= rules.maxRounds then return false end
  for _, map in ipairs(cjson.decode(ARGV[10])) do
    if t.mapName == map then return true end
  end
  return false
end

local current = redis.call("GET", active(id))
if current then
  local ticket = redis.call("GET", "match:ticket:" .. current)
  local t
  if ticket then
    local ok, decoded = pcall(cjson.decode, ticket)
    if not ok or type(decoded) ~= "table" then return '{"status":"blocked"}' end
    t = decoded
  end
  -- A duplicated participant can never start a 1v1. Let each caller drop
  -- only its own stale pointer, leaving live and settling matches alone.
  local broken = t and t.matchId == current and t.status == "awaiting_host"
    and t.host_id and t.host_id == t.client_id
    and redis.call("EXISTS", "match:report:" .. current) == 0
  if ticket and not broken then
    if t.matchId ~= current or (id ~= t.host_id and id ~= t.client_id)
        or t.host_id == t.client_id or not supported(t)
        or redis.call("GET", active(t.host_id)) ~= current or redis.call("GET", active(t.client_id)) ~= current
        or (t.status ~= "ready" and t.status ~= "awaiting_host") then
      return '{"status":"blocked"}'
    end
    -- Only participants polling a live session may renew its lease.
    if action == "poll" and t.status == "ready" and not t.reporting
        and redis.call("EXISTS", "match:report:" .. current) == 0 then
      return renew("match:ticket:" .. current, t)
    end
    return ticket
  end
  redis.call("DEL", active(id))
end
if action == "leave" then return idle end
local clock = redis.call("TIME")
local now = clock[1]*1000 + math.floor(clock[2]/1000)
local function read(player)
  local raw = redis.call("HGET", meta, player)
  if raw then
    local info = cjson.decode(raw)
    if now - info.lastSeenMs < ttl then return info end
    retire(player, info.attempt)
  end
  remove(player)
end
local me = read(id)
if action == "join" then
  if attempt ~= "" and redis.call("EXISTS", "queue:cancelled:" .. id .. ":" .. attempt) == 1 then return idle end
  if me and me.attempt ~= attempt then retire(id, me.attempt) end
  me = me or {joinedAtMs=now, joinedUs=tonumber(clock[2])}
  me.username, me.elo, me.attempt = ARGV[5], tonumber(ARGV[6]), attempt
  redis.call("ZADD", queue, me.elo, id)
elseif not me then
  return idle
end
me.lastSeenMs = now
redis.call("HSET", meta, id, cjson.encode(me))

local function earlier(a,b)
  return a.joinedAtMs < b.joinedAtMs or
    (a.joinedAtMs == b.joinedAtMs and a.joinedUs < b.joinedUs)
end
-- Use the longer queue wait, even when the newcomer triggers pairing.
local function eloWindow(waitMs)
  if waitMs < 10000 then return 100 end
  if waitMs < 20000 then return 250 end
  if waitMs < 30000 then return 500 end
  return math.huge
end

local peer, other, bestGap
-- A long enough wait allows any rating gap. ZRANGE also gives a stable final tie-break.
for _, candidate in ipairs(redis.call("ZRANGE", queue, 0, -1)) do
  if candidate ~= id then
    local info = read(candidate)
    if info and redis.call("EXISTS", active(candidate)) == 1 then
      remove(candidate)
    elseif info then
      local waited = now - math.min(me.joinedAtMs, info.joinedAtMs)
      local gap = math.abs(me.elo - info.elo)
      if gap <= eloWindow(waited) and
         (not other or gap < bestGap or (gap == bestGap and earlier(info, other))) then
        peer, other, bestGap = candidate, info, gap
      end
    end
  end
end
if not peer then
  return cjson.encode({status="queued", waitSec=math.floor((now-me.joinedAtMs)/1000)})
end

local function player(pid, info) return {id=pid, username=info.username, eloRating=info.elo} end
-- Construct the ordered pair directly. Avoid a simultaneous Lua swap when
-- the earlier player triggers pairing on a heartbeat.
local function assignment(host, client)
  return cjson.encode({
    matchId=matchId, host_id=host.id, client_id=client.id, host=host, client=client,
    mapName=ARGV[7], rules=cjson.decode(ARGV[8]), status="awaiting_host"
  })
end
local ticket
if earlier(me, other) then
  ticket = assignment(player(id, me), player(peer, other))
else
  ticket = assignment(player(peer, other), player(id, me))
end
-- Validate the serialized record before removing either queue entry.
local pair = cjson.decode(ticket)
if id == peer or pair.host.id ~= pair.host_id or pair.client.id ~= pair.client_id
    or not ((pair.host_id == id and pair.client_id == peer)
         or (pair.host_id == peer and pair.client_id == id)) then
  return '{"status":"blocked"}'
end
retire(id, me.attempt)
retire(peer, other.attempt)
remove(id)
remove(peer)
redis.call("SET", "match:ticket:" .. matchId, ticket, "EX", 120)
redis.call("SET", active(id), matchId, "EX", 120)
redis.call("SET", active(peer), matchId, "EX", 120)
return ticket
`;

export const sessionScript = readyLease + `
local raw = redis.call("GET", KEYS[1])
if not raw then return 404 end
local t = cjson.decode(raw)
if t.host_id ~= ARGV[1] then return 403 end
if t.matchId ~= ARGV[3] or t.host_id == t.client_id
    or (t.status ~= "awaiting_host" and t.status ~= "ready")
    or redis.call("GET", "player:active_match:" .. t.host_id) ~= t.matchId
    or redis.call("GET", "player:active_match:" .. t.client_id) ~= t.matchId then return 409 end
if t.status == "ready" and t.eosJoinCode == ARGV[2] then return 200 end
if t.reporting or redis.call("EXISTS", "match:report:" .. t.matchId) == 1 then return 409 end
t.status = "ready"
t.eosJoinCode = ARGV[2]
renew(KEYS[1], t)
return 200
`;
