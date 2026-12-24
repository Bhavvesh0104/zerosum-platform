// Redis time keeps heartbeats and queue age consistent across API replicas.
export const queueScript = `
local queue, meta = KEYS[1], KEYS[2]
local id, action, matchId = ARGV[1], ARGV[2], ARGV[3]
local ttl = tonumber(ARGV[4])
local function active(player) return "player:active_match:" .. player end
local function remove(player)
  redis.call("ZREM", queue, player)
  redis.call("HDEL", meta, player)
end
if action == "leave" then
  remove(id)
  return "{}"
end

local current = redis.call("GET", active(id))
if current then
  local ticket = redis.call("GET", "match:ticket:" .. current)
  if ticket then
    local t = cjson.decode(ticket)
    -- Three rounds can last longer than ten minutes. A live EOS session
    -- renews its lease on status polls without reviving released players.
    if action == "poll" and t.status == "ready" then
      redis.call("EXPIRE", "match:ticket:" .. current, 600)
      for _, pid in ipairs({t.host_id, t.client_id}) do
        if redis.call("GET", active(pid)) == current then redis.call("EXPIRE", active(pid), 600) end
      end
    end
    return ticket
  end
  redis.call("DEL", active(id))
end
local clock = redis.call("TIME")
local now = clock[1]*1000 + math.floor(clock[2]/1000)
local function read(player)
  local raw = redis.call("HGET", meta, player)
  if raw then
    local info = cjson.decode(raw)
    if now - info.lastSeenMs <= ttl then return info end
  end
  remove(player)
end
local me = read(id)
if action == "join" then
  me = me or {joinedAtMs=now, joinedUs=tonumber(clock[2])}
  me.username, me.elo = ARGV[5], tonumber(ARGV[6])
  redis.call("ZADD", queue, me.elo, id)
elseif not me then
  return '{"status":"idle","waitSec":0}'
end
me.lastSeenMs = now
redis.call("HSET", meta, id, cjson.encode(me))

local function earlier(a,b)
  return a.joinedAtMs < b.joinedAtMs or
    (a.joinedAtMs == b.joinedAtMs and a.joinedUs < b.joinedUs)
end
local peer, other
for _, candidate in ipairs(redis.call("ZRANGEBYSCORE", queue, me.elo-1000, me.elo+1000)) do
  if candidate ~= id then
    local info = read(candidate)
    if info then
      local waited = now - math.min(me.joinedAtMs, info.joinedAtMs)
      local window = math.min(1000, 150 + 100 * math.floor(waited / 10000))
      if math.abs(me.elo - info.elo) <= window and (not other or earlier(info, other)) then
        if redis.call("EXISTS", active(candidate)) == 0 then
          peer, other = candidate, info
        else
          remove(candidate)
        end
      end
    end
  end
end
if not peer then
  return cjson.encode({status="queued", waitSec=math.floor((now-me.joinedAtMs)/1000)})
end

local function player(pid, info) return {id=pid, username=info.username, eloRating=info.elo} end
local host, client = player(peer, other), player(id, me)
if earlier(me, other) then host, client = client, host end
local ticket = cjson.encode({
  matchId=matchId, host_id=host.id, client_id=client.id, host=host, client=client,
  mapName=ARGV[7], rules=cjson.decode(ARGV[8]), status="awaiting_host"
})
remove(id)
remove(peer)
redis.call("SET", "match:ticket:" .. matchId, ticket, "EX", 600)
redis.call("SET", active(id), matchId, "EX", 600)
redis.call("SET", active(peer), matchId, "EX", 600)
return ticket
`;

export const sessionScript = `
local raw = redis.call("GET", KEYS[1])
if not raw then return 404 end
local t = cjson.decode(raw)
if t.host_id ~= ARGV[1] then return 403 end
if t.status ~= "awaiting_host" and t.status ~= "ready" then return 409 end
t.status, t.eosJoinCode = "ready", ARGV[2]
redis.call("SET", KEYS[1], cjson.encode(t), "KEEPTTL")
return 200
`;
