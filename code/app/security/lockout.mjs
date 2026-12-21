// 登录失败锁定（0.2.13；1.0.21 B4）：按「来源 IP + 账号」组合计数、锁定、管理员解锁。
// 同一账号从不同 IP 登录、同一出口 IP 下不同账号登录，各自独立计数，不连坐。
// 状态保存在内存（与旧版限流一致，重启即清空），不落盘，避免磁盘上出现用户名/来源 IP 的历史。
export const DEFAULT_LOCKOUT = Object.freeze({ maxFailures: 5, lockMinutes: 15 });

function normalizeOptions(options = {}) {
  const maxFailures = Math.min(20, Math.max(3, Math.trunc(Number(options.maxFailures) || DEFAULT_LOCKOUT.maxFailures)));
  const lockMinutes = Math.min(1440, Math.max(1, Math.trunc(Number(options.lockMinutes) || DEFAULT_LOCKOUT.lockMinutes)));
  return { maxFailures, lockMinutes, windowMs: lockMinutes * 60 * 1000 };
}

function partsOf({ username, ip } = {}) {
  return {
    userKey: String(username || '').trim().toLowerCase(),
    ipKey: String(ip || '').trim(),
  };
}

function comboKey(ipKey, userKey) {
  return `${ipKey}\u0000${userKey}`;
}

export function createLockout(options = {}) {
  let config = normalizeOptions(options);
  const combos = new Map();

  function entryFor(map, key, now) {
    const found = map.get(key);
    if (!found) return null;
    if (found.lockedUntil && found.lockedUntil <= now) {
      map.delete(key);
      return null;
    }
    if (!found.lockedUntil && now - found.firstAt > config.windowMs) {
      map.delete(key);
      return null;
    }
    return found;
  }

  function lockState(found, now) {
    if (!found) return { locked: false, retryAfterSeconds: 0 };
    if (found.lockedUntil && found.lockedUntil > now) {
      return { locked: true, retryAfterSeconds: Math.ceil((found.lockedUntil - now) / 1000) };
    }
    return { locked: false, retryAfterSeconds: 0 };
  }

  function view(key) {
    const [ipKey, userKey] = key.split('\u0000');
    return { key, ipKey, userKey };
  }

  function check({ username, ip, now = Date.now() } = {}) {
    const { userKey, ipKey } = partsOf({ username, ip });
    if (!userKey && !ipKey) return { locked: false, retryAfterSeconds: 0 };
    const found = entryFor(combos, comboKey(ipKey, userKey), now);
    const state = lockState(found, now);
    if (state.locked) {
      return {
        ...state,
        dimension: 'account+ip',
        username: userKey,
        ip: ipKey,
        maxFailures: config.maxFailures,
        lockMinutes: config.lockMinutes,
      };
    }
    return { locked: false, retryAfterSeconds: 0 };
  }

  function recordFailure({ username, ip, now = Date.now() } = {}) {
    const { userKey, ipKey } = partsOf({ username, ip });
    if (!userKey && !ipKey) return { accountLocked: false, ipLocked: false, dimension: 'account+ip' };
    const key = comboKey(ipKey, userKey);
    const found = entryFor(combos, key, now) || { count: 0, firstAt: now, lockedUntil: 0 };
    found.count += 1;
    if (found.count >= config.maxFailures && !found.lockedUntil) {
      found.lockedUntil = now + config.lockMinutes * 60 * 1000;
    }
    combos.set(key, found);
    const locked = Boolean(found.lockedUntil);
    return { accountLocked: locked, ipLocked: locked, dimension: 'account+ip' };
  }

  // 登录成功：只清该「IP + 账号」组合的失败计数；其他组合不受影响。
  function recordSuccess({ username, ip, now = Date.now() } = {}) {
    void now;
    const { userKey, ipKey } = partsOf({ username, ip });
    if (!userKey && !ipKey) return;
    combos.delete(comboKey(ipKey, userKey));
  }

  /**
   * 管理员解锁：username 与 ip 都给定时只清该组合；
   * 只给 username 清该账号在所有 IP 的组合；只给 ip 清该 IP 下所有账号的组合。
   */
  function unlock({ username, ip } = {}) {
    const { userKey, ipKey } = partsOf({ username, ip });
    if (!userKey && !ipKey) return false;
    if (userKey && ipKey) return combos.delete(comboKey(ipKey, userKey));
    let removed = false;
    for (const key of [...combos.keys()]) {
      const item = view(key);
      const hit = userKey ? item.userKey === userKey : item.ipKey === ipKey;
      if (!hit) continue;
      combos.delete(key);
      removed = true;
    }
    return removed;
  }

  function configure(next = {}) {
    config = normalizeOptions({ ...config, ...next });
    return config;
  }

  function snapshot(now = Date.now()) {
    const out = [];
    for (const [key, found] of combos.entries()) {
      if (!found.lockedUntil || found.lockedUntil <= now) continue;
      const item = view(key);
      out.push({
        username: item.userKey,
        ip: item.ipKey,
        failures: found.count,
        retryAfterSeconds: Math.ceil((found.lockedUntil - now) / 1000),
        lockedUntil: new Date(found.lockedUntil).toISOString(),
      });
    }
    return {
      maxFailures: config.maxFailures,
      lockMinutes: config.lockMinutes,
      dimension: 'account+ip',
      // 兼容旧视图：accounts 给「按账号」展示的行，addresses 给「按 IP」展示的行；二者都是组合条目。
      accounts: out.map((row) => ({ username: row.username, ip: row.ip, failures: row.failures, retryAfterSeconds: row.retryAfterSeconds, lockedUntil: row.lockedUntil })),
      addresses: out.map((row) => ({ ip: row.ip, username: row.username, failures: row.failures, retryAfterSeconds: row.retryAfterSeconds, lockedUntil: row.lockedUntil })),
      combos: out,
    };
  }

  function reset() {
    combos.clear();
  }

  return { check, recordFailure, recordSuccess, unlock, configure, snapshot, reset, get config() { return { ...config }; } };
}
