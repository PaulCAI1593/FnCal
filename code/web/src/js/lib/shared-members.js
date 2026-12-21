/**
 * 1.0.0 P1（用户 2026-12-06）：共享日历里新建日程时，「参与者」默认带上共享成员。
 *
 * 本地账号没有邮箱，所以成员条目只存 `uid` + `name`（`status` 给个初始值），
 * 导出 ICS 时由 ics.js 跳过没有 email 的条目，不写 ATTENDEE。
 *
 * 纯函数，便于单测：给定日历与用户名单，返回要预填的参与者行。
 */

/** 完整 UUID 字符串：旧数据把账号 id 直接存进 name 时的识别依据。 */
const UID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UNKNOWN_GUEST = '未知用户';

function usableName(name, uid) {
  const text = String(name == null ? '' : name).trim();
  if (!text) return '';
  if (uid && text === String(uid).trim()) return '';
  if (UID_RE.test(text)) return '';
  return text;
}

function directoryName(users, uid) {
  if (!uid) return '';
  const list = Array.isArray(users) ? users : [];
  const hit = list.find((u) => u && String(u.id || u.uid || '') === uid);
  if (!hit) return '';
  return usableName(hit.displayName || hit.username || hit.name || '', uid);
}

/**
 * 1.0.24：参与者显示名的唯一解析函数（详情参与者行与编辑器胶囊共用）。
 *
 * 规则：
 *  - 有邮箱：`名称 — 邮箱`，无名称只显示邮箱（原规则不变）；
 *  - 本地账号：可用 name → 本机账号目录按 uid 取 displayName →
 *    `未知用户（尾号 xxxxxx）`（uid 后 6 位）；uid 也没有时 `未知用户`；
 *  - name 为空、name === uid、name/目录结果仍是完整 uid 时都视为不可用，
 *    不把完整 uid 显示给用户。
 *
 * @param {object|null} guest 参与者（`{ email?, name?, uid?, status? }`）
 * @param {Array<{id?: string, uid?: string, displayName?: string}>} users 本机账号目录
 */
export function guestLabel(guest, users = []) {
  if (!guest) return '';
  if (guest.email) return guest.name ? `${guest.name} — ${guest.email}` : guest.email;
  const rawName = String(guest.name == null ? '' : guest.name).trim();
  const rawUid = String(guest.uid == null ? '' : guest.uid).trim();
  const uid = rawUid || (UID_RE.test(rawName) ? rawName : '');
  const direct = usableName(rawName, uid);
  if (direct) return direct;
  const resolved = directoryName(users, uid);
  if (resolved) return resolved;
  if (uid) return `${UNKNOWN_GUEST}（尾号 ${uid.slice(-6)}）`;
  if (rawName) return UNKNOWN_GUEST;
  return '';
}

/** 该参与者是否需要本机账号目录才能显示（无邮箱且自身 name 不可用）。 */
export function guestNeedsDirectory(guest) {
  if (!guest || guest.email) return false;
  const rawName = String(guest.name == null ? '' : guest.name).trim();
  const rawUid = String(guest.uid == null ? '' : guest.uid).trim();
  const uid = rawUid || (UID_RE.test(rawName) ? rawName : '');
  if (usableName(rawName, uid)) return false;
  return Boolean(uid) || Boolean(rawName);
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
      const hit = list.find((u) => u && (u.id || u.uid) === s.uid);
      return { uid: s.uid, name: (hit && (hit.displayName || hit.username || hit.name)) || '', status: 'accepted' };
    })
    .filter((row) => row.name);
}
