import { createHash } from 'node:crypto';

export const UPDATE_LOCATION_LUA = `
if not KEYS[1] or not KEYS[2] or not KEYS[3] then
  return redis.error_reply('ERR missing required location keys')
end
local riderId = ARGV[1]
local lng = tonumber(ARGV[2])
local lat = tonumber(ARGV[3])
local ttl = tonumber(ARGV[4])
if not riderId or riderId == '' or not lng or not lat or not ttl or ttl <= 0 then
  return redis.error_reply('ERR invalid location arguments')
end
if lat < -85.05112878 or lat > 85.05112878 or lng < -180 or lng > 180 then
  return redis.error_reply('ERR location coordinates out of bounds')
end
local geoType = redis.call('TYPE', KEYS[1]).ok
if geoType ~= 'none' and geoType ~= 'zset' then
  return redis.error_reply('WRONGTYPE invalid geo index key type')
end
local lastSeenType = redis.call('TYPE', KEYS[2]).ok
if lastSeenType ~= 'none' and lastSeenType ~= 'zset' then
  return redis.error_reply('WRONGTYPE invalid last-seen index key type')
end
local locType = redis.call('TYPE', KEYS[3]).ok
if locType ~= 'none' and locType ~= 'hash' then
  return redis.error_reply('WRONGTYPE invalid rider location key type')
end
local t = redis.call('TIME')
local nowMs = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
redis.call('GEOADD', KEYS[1], ARGV[2], ARGV[3], riderId)
redis.call('ZADD', KEYS[2], nowMs, riderId)
redis.call('HSET', KEYS[3], 'lat', ARGV[3], 'lng', ARGV[2], 'last_seen_ms', tostring(nowMs))
redis.call('EXPIRE', KEYS[3], math.floor(ttl))
return tostring(nowMs)
`.trim();

export const UPDATE_LOCATION_LUA_SHA1 = createHash('sha1')
  .update(UPDATE_LOCATION_LUA)
  .digest('hex');

export const CLEANUP_STALE_RIDERS_LUA = `
local cutoffArg = tonumber(ARGV[1])
local batchArg = tonumber(ARGV[2])
if not cutoffArg or not batchArg or batchArg <= 0 then
  return redis.error_reply('ERR invalid cleanup arguments')
end
local t = redis.call('TIME')
local nowMs = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local cutoffMs = nowMs - cutoffArg
local staleIds = redis.call('ZRANGEBYSCORE', KEYS[2], '-inf', cutoffMs, 'LIMIT', 0, math.floor(batchArg))
local removed = 0
for _, id in ipairs(staleIds) do
  local score = redis.call('ZSCORE', KEYS[2], id)
  if score and tonumber(score) <= cutoffMs then
    redis.call('ZREM', KEYS[1], id)
    redis.call('ZREM', KEYS[2], id)
    removed = removed + 1
  end
end
return { removed, #staleIds, nowMs }
`.trim();

export const CLEANUP_STALE_RIDERS_LUA_SHA1 = createHash('sha1')
  .update(CLEANUP_STALE_RIDERS_LUA)
  .digest('hex');
