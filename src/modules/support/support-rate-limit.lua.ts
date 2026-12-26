import { createHash } from 'node:crypto';

export const SUPPORT_RATE_LIMIT_LUA = `
local windowSec = tonumber(ARGV[1])
if not windowSec or windowSec <= 0 then
  return redis.error_reply('ERR invalid rate limit window')
end
local current = redis.call('INCR', KEYS[1])
local ttl = redis.call('TTL', KEYS[1])
if current == 1 or ttl < 0 then
  local w = math.floor(windowSec)
  redis.call('EXPIRE', KEYS[1], w)
  ttl = w
end
return { current, ttl }
`.trim();

export const SUPPORT_RATE_LIMIT_LUA_SHA1 = createHash('sha1')
  .update(SUPPORT_RATE_LIMIT_LUA)
  .digest('hex');
