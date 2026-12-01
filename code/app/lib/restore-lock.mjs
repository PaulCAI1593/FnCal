// 0.9.6 S2-c：恢复期写锁。
//
// 只锁「一个人的写入」，不是全局锁：一个用户的恢复不应该让别人的日历一起只读。
// 读操作不受影响 —— 恢复期间客户端仍要能 PROPFIND/GET，否则界面像掉线。
//
// 时间的两个上限：
//   `STALE_MS`（5 分钟）是心跳空窗：restore 每推进一步调一次 `heartbeat()`；
//   空窗超了说明进程崩了或卡死，锁自己释放，不会把用户永久锁住。
//   `ABSOLUTE_MAX_MS`（4 小时）是绝对上限：即使进程还活着、心跳还在，
//   超过这个时长也强制放锁 —— 一份超大备份卡住不该变成永久只读。
//
// 进程重启不需要额外处理：锁就在内存里，重启即空。

export const RESTORE_LOCK_STALE_MS = 5 * 60 * 1000;
export const RESTORE_LOCK_MAX_MS = 4 * 60 * 60 * 1000;

export function createRestoreLock({
  logger = null,
  staleMs = RESTORE_LOCK_STALE_MS,
  maxMs = RESTORE_LOCK_MAX_MS,
  now = () => Date.now(),
} = {}) {
  // userId -> { token, reason, since, heartbeatAt, timer }
  const locks = new Map();

  function log(event, detail = {}) {
    if (logger && typeof logger.event === 'function') logger.event(event, detail);
  }

  function armTimer(userId, lock) {
    if (lock.timer) clearTimeout(lock.timer);
    const idleLeft = Math.max(0, staleMs - (now() - lock.heartbeatAt));
    const ageLeft = Math.max(0, maxMs - (now() - lock.since));
    const wait = Math.min(idleLeft, ageLeft);
    lock.timer = setTimeout(() => {
      lock.timer = null;
      const current = locks.get(userId);
      if (current !== lock) return;
      const idle = now() - lock.heartbeatAt;
      const age = now() - lock.since;
      if (idle >= staleMs || age >= maxMs) {
        release(userId, lock.token, idle >= staleMs ? 'stale' : 'absolute-max');
        return;
      }
      armTimer(userId, lock);
    }, wait);
    if (lock.timer && typeof lock.timer.unref === 'function') lock.timer.unref();
  }

  /** 取锁。已被别人（另一次恢复）持有时返回 null。 */
  function acquire(userId, { reason = 'restore' } = {}) {
    if (!userId) return null;
    const existing = blocked(userId);
    if (existing) return null;
    const lock = {
      token: `restore-${now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
      reason,
      since: now(),
      heartbeatAt: now(),
      timer: null,
    };
    locks.set(userId, lock);
    armTimer(userId, lock);
    log('restore-lock-acquired', { userId, token: lock.token, reason });
    return lock;
  }

  /** 放锁。token 不符（锁已被超时释放并被别人取走）时什么也不做。 */
  function release(userId, token, why = 'done') {
    const lock = locks.get(userId);
    if (!lock) return false;
    if (token && lock.token !== token) return false;
    if (lock.timer) clearTimeout(lock.timer);
    locks.delete(userId);
    log('restore-lock-released', { userId, reason: why, heldMs: now() - lock.since });
    return true;
  }

  /** 这个用户现在是否在恢复：返回锁对象或 null（顺手处理超时）。 */
  function blocked(userId) {
    if (!userId) return null;
    const lock = locks.get(userId);
    if (!lock) return null;
    const idle = now() - lock.heartbeatAt;
    const age = now() - lock.since;
    if (idle >= staleMs || age >= maxMs) {
      release(userId, lock.token, idle >= staleMs ? 'stale' : 'absolute-max');
      return null;
    }
    return lock;
  }

  /** 恢复在推进：重置空窗计时。token 不符返回 false。 */
  function heartbeat(userId, token) {
    const lock = locks.get(userId);
    if (!lock || lock.token !== token) return false;
    lock.heartbeatAt = now();
    armTimer(userId, lock);
    return true;
  }

  function state() {
    const items = [];
    for (const [userId, lock] of locks.entries()) {
      items.push({
        userId,
        reason: lock.reason,
        heldMs: now() - lock.since,
        idleMs: now() - lock.heartbeatAt,
      });
    }
    return items;
  }

  return { acquire, release, blocked, heartbeat, state, staleMs, maxMs };
}
