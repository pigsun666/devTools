local existing = redis.call('TYPE', KEYS[1]).ok
local wanted = ARGV[1]
if ARGV[2] == '1' and existing ~= 'none' then
  return redis.error_reply('DEVTOOLS_KEY_EXISTS')
end
if ARGV[2] == '0' and existing == 'none' then
  return redis.error_reply('DEVTOOLS_KEY_MISSING')
end
if existing ~= 'none' and existing ~= wanted then
  return redis.error_reply('DEVTOOLS_TYPE_CHANGED')
end
if wanted == 'string' then
  if existing == 'string' and redis.call('STRLEN', KEYS[1]) > 65536 then
    return redis.error_reply('DEVTOOLS_VALUE_TOO_LARGE')
  end
  return redis.call('SET', KEYS[1], ARGV[3], 'KEEPTTL')
end
if redis.call('EXISTS', KEYS[2]) == 1 then
  return redis.error_reply('DEVTOOLS_STAGE_EXISTS')
end
local sizes = { hash = 'HLEN', list = 'LLEN', set = 'SCARD', zset = 'ZCARD' }
if existing ~= 'none' and redis.call(sizes[wanted], KEYS[1]) > 200 then
  return redis.error_reply('DEVTOOLS_VALUE_TOO_LARGE')
end
local commands = { hash = 'HSET', list = 'RPUSH', set = 'SADD', zset = 'ZADD' }
redis.call(commands[wanted], KEYS[2], unpack(ARGV, 3))
local ttl = redis.call('PTTL', KEYS[1])
if ttl >= 0 then redis.call('PEXPIRE', KEYS[2], math.max(ttl, 1)) end
local moved = redis.pcall('RENAME', KEYS[2], KEYS[1])
if type(moved) == 'table' and moved.err then
  redis.call('DEL', KEYS[2])
  return moved
end
return moved
