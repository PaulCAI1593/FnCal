/**
 * 1.0.0 P1（用户 2026-12-06）：共享日历里新建日程时，「参与者」默认带上共享成员。
 *
 * 本地账号没有邮箱，所以成员条目只存 `uid` + `name`（`status` 给个初始值），
 * 导出 ICS 时由 ics.js 跳过没有 email 的条目，不写 ATTENDEE。
 *
 * 纯函数，便于单测：给定日历与用户名单，返回要预填的参与者行。
 */

/** 参与者行显示名：有邮箱用「名称 — 邮箱」，本地账号只有名称。 */
export function guestLabel(guest) {
  if (!guest) return '';
  if (guest.email) return guest.name ? `${guest.name} — ${guest.email}` : guest.email;
  return guest.name || guest.uid || '';
}

/**
 * 依据当前日历算出要预填的参与者。
 *
 * - 参与者视角（`shared === true`）：只知道发起人，预填发起人一条。
 * - 发起人视角（`shares` 非空）：预填已接受共享的人，名称从用户名单里查。
 * - 自己的、未共享的日历：返回空数组。
 *
 * @param {object|null} cal 当前日历
 * @param {Array<{id: string, displayName?: string}>} users 可用的本地用户
 * @returns {Array<{uid: string, name: string, status: string}>}
 */
export function sharedMemberRows(cal, users = []) {
  if (!cal) return [];
  const list = Array.isArray(users) ? users : [];
  if (cal.shared === true) {
    if (!cal.sharedBy) return [];
    return [{ uid: cal.ownerId || '', name: cal.sharedBy, status: 'accepted' }];
  }
  const shares = Array.isArray(cal.shares) ? cal.shares : [];
  return shares
    .map((s) => {
      const hit = list.find((u) => u && u.id === s.uid);
      return { uid: s.uid, name: (hit && hit.displayName) || '', status: 'accepted' };
    })
    .filter((row) => row.name);
}
