/**
 * 1.0.0 P1（日历共享）：共享邀请的状态源（顶栏/底栏铃铛 + 邀请区块）。
 *
 * 与 `ai-badge.js` 同构，但只服务共享邀请：
 *   - 数据来自 `GET /api/v1/shares/invites`（发起人名、日历名、权限）；
 *   - 失败按 0 条处理（fail-closed：宁可不亮，也不给一个点不掉的入口）；
 *   - 60 秒轮询；页面隐藏时跳过；回前台/聚焦各补一次，最小间隔 15 秒；
 *   - 接受/拒绝后由调用方 `refreshShareBadge()` 立即刷新，不等轮询。
 */
export const SHARE_POLL_INTERVAL_MS = 60_000;
export const SHARE_MIN_REFRESH_GAP_MS = 15_000;

const EMPTY = Object.freeze({ invites: [], count: 0, loaded: false });

let state = { ...EMPTY };
const listeners = new Set();
let timerId = null;
let started = false;
let inflight = null;
let lastRequestAt = 0;
let source = null;

function notify() {
  const snapshot = { ...state, invites: state.invites.slice() };
  listeners.forEach((fn) => {
    try {
      fn(snapshot);
    } catch {
      /* 订阅者异常不影响状态源 */
    }
  });
}

function apply(next, { force = false } = {}) {
  const changed = next.count !== state.count
    || (next.invites || []).length !== state.invites.length
    || next.loaded !== state.loaded;
  state = {
    invites: Array.isArray(next.invites) ? next.invites : [],
    count: Number(next.count) || 0,
    loaded: next.loaded === true,
  };
  if (changed || force) notify();
}

export function getShareBadgeState() {
  return { ...state, invites: state.invites.slice() };
}

export function onShareBadgeChange(fn) {
  if (typeof fn !== 'function') return () => {};
  listeners.add(fn);
  try {
    fn(getShareBadgeState());
  } catch {
    /* 同上 */
  }
  return () => listeners.delete(fn);
}

export async function refreshShareBadge() {
  if (inflight) return inflight;
  lastRequestAt = Date.now();
  inflight = (async () => {
    try {
      if (!source || typeof source.listShareInvites !== 'function') {
        apply({ ...EMPTY, loaded: true });
        return getShareBadgeState();
      }
      const payload = await source.listShareInvites();
      const invites = payload && Array.isArray(payload.invites) ? payload.invites : [];
      apply({ invites, count: invites.length, loaded: true }, { force: true });
    } catch {
      apply({ ...EMPTY, loaded: true }, { force: true });
    } finally {
      inflight = null;
    }
    return getShareBadgeState();
  })();
  return inflight;
}

function refreshIfDue() {
  if (Date.now() - lastRequestAt < SHARE_MIN_REFRESH_GAP_MS) return;
  void refreshShareBadge();
}

function handleVisibility() {
  if (typeof document === 'undefined' || document.hidden) return;
  refreshIfDue();
}

export function startShareBadge(store) {
  source = store;
  if (started) return;
  started = true;
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', handleVisibility);
  if (typeof window !== 'undefined') window.addEventListener('focus', refreshIfDue);
  timerId = setInterval(() => {
    if (typeof document !== 'undefined' && document.hidden) return;
    void refreshShareBadge();
  }, SHARE_POLL_INTERVAL_MS);
  if (timerId && typeof timerId.unref === 'function') timerId.unref();
  void refreshShareBadge();
}

export function stopShareBadge() {
  if (timerId !== null) {
    clearInterval(timerId);
    timerId = null;
  }
  if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', handleVisibility);
  if (typeof window !== 'undefined') window.removeEventListener('focus', refreshIfDue);
  started = false;
  inflight = null;
  lastRequestAt = 0;
}

/** 接受邀请：写入发起人日历成员表 → 刷新日历集合 → 刷新邀请计数。 */
export async function acceptShareInvite(inviteId) {
  if (!source) throw new Error('share badge not started');
  const payload = await source.acceptShareInvite(inviteId);
  await refreshShareBadge();
  return payload;
}

/** 拒绝邀请：删除邀请文件 → 刷新计数。 */
export async function rejectShareInvite(inviteId) {
  if (!source) throw new Error('share badge not started');
  const payload = await source.rejectShareInvite(inviteId);
  await refreshShareBadge();
  return payload;
}

/** 仅测试用：把状态与限流时间归零，不影响定时器。 */
export function __resetShareBadgeForTest() {
  state = { ...EMPTY };
  listeners.clear();
  inflight = null;
  lastRequestAt = 0;
}
