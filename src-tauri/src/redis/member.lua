-- A single-item change must never recreate a deleted key or silently clobber
-- an update that arrived between displaying the row and pressing Save.
local key = KEYS[1]
local kind, op, id, old, value, marker = unpack(ARGV)
if redis.call('TYPE', key).ok ~= kind then return redis.error_reply('DEVTOOLS_TYPE_CHANGED') end
local function stale() return redis.error_reply('DEVTOOLS_MEMBER_CHANGED') end
if kind == 'list' then
  if op == 'add' then return redis.call('RPUSH', key, value) end
  if redis.call('LINDEX', key, id) ~= old then return stale() end
  if op == 'remove' then
    -- LREM by value alone could delete the wrong duplicate.
    -- Redis does not roll back earlier Lua writes after an error.
    if redis.acl_check_cmd and not redis.acl_check_cmd('LREM', key, 1, marker) then
      return redis.error_reply('NOPERM LREM')
    end
    redis.call('LSET', key, id, marker)
    local removed = redis.pcall('LREM', key, 1, marker)
    if removed ~= 1 then
      redis.call('LSET', key, id, old)
      if type(removed) == 'table' and removed.err then return removed end
      return stale()
    end
    return removed
  end
  return redis.call('LSET', key, id, value)
end
if kind == 'set' then
  if op == 'add' then
    if redis.call('SADD', key, value) == 0 then return stale() end
    return 1
  end
  if redis.call('SISMEMBER', key, id) == 0 then return stale() end
  if op == 'remove' then return redis.call('SREM', key, id) end
  if redis.acl_check_cmd and not redis.acl_check_cmd('SREM', key, id) then
    return redis.error_reply('NOPERM SREM')
  end
  if redis.call('SADD', key, value) == 0 then return stale() end
  local removed = redis.pcall('SREM', key, id)
  if removed ~= 1 then
    redis.call('SREM', key, value)
    if type(removed) == 'table' and removed.err then return removed end
    return stale()
  end
  return removed
end
local current = redis.call(kind == 'hash' and 'HGET' or 'ZSCORE', key, id)
if (op == 'add' and current) or (op ~= 'add' and current ~= old) then return stale() end
if op == 'remove' then return redis.call(kind == 'hash' and 'HDEL' or 'ZREM', key, id) end
if kind == 'hash' then return redis.call('HSET', key, id, value) end
return redis.call('ZADD', key, value, id)
