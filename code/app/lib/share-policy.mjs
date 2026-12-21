/**
 * 1.0.19 共享权限统一判定（H2 / 规则表 §4）。
 *
 * 唯一口径：角色只看服务端当前的共享状态——共享日历的成员名单（接受状态）或共享日程的
 * 参与者（本地账号 uid + 已接受）。不信任调用方传入的角色、权限或参与者字段。
 *
 * 角色三档：
 *   owner  发起人：全部动作。
 *   write  读写成员 / 读写参与人：查看、编辑已有内容、自己的视图偏好、退出；不能新建、删除、
 *          换日历、拆分复制、增删参与人、改权限、交接；循环规则（H1）也只能发起人改。
 *   read   只读成员 / 只读参与人：只能查看与自己的视图偏好、退出。
 *
 * 任务不共享（G5）：本模块不提供任务的共享判定，调用方不得对任务使用共享语义。
 *
 * 本文件是纯函数，不做 IO；调用方负责从 store 读出最新共享状态后传入。
 */

export const ROLE = Object.freeze({ OWNER: 'owner', WRITE: 'write', READ: 'read' });

/** 所有动作。 */
export const ACTION = Object.freeze({
  VIEW: 'view',
  CREATE: 'create',
  EDIT: 'edit',
  DELETE: 'delete',
  MANAGE: 'manage',        // 日历属性、成员与共享设置
  TRANSFER: 'transfer',    // 发起人交接
  PARTICIPANTS: 'participants', // 增删参与人 / 改参与人权限
  PREFERENCE: 'preference',     // 自己的显示 / 颜色 / 提醒（本地视图偏好）
  LEAVE: 'leave',               // 主动退出
  EXPORT: 'export',             // 导出 / 打印（H7：等同查看）
});

const OWNER_ONLY = new Set([
  ACTION.CREATE,
  ACTION.DELETE,
  ACTION.MANAGE,
  ACTION.TRANSFER,
  ACTION.PARTICIPANTS,
]);

/** 每个角色允许的动作。 */
const ALLOWED = {
  [ROLE.OWNER]: new Set(Object.values(ACTION)),
  [ROLE.WRITE]: new Set([ACTION.VIEW, ACTION.EDIT, ACTION.PREFERENCE, ACTION.LEAVE, ACTION.EXPORT]),
  [ROLE.READ]: new Set([ACTION.VIEW, ACTION.PREFERENCE, ACTION.LEAVE, ACTION.EXPORT]),
};

const deny = (reason) => ({ allowed: false, reason });
const allow = () => ({ allowed: true, reason: '' });

/**
 * 共享日历上的角色。`access` 来自 file-store 的共享访问结果：
 *   { ownerId, role: 'write'|'read' }（本人日历 ownerId === viewerId）。
 * 未知日历（access 为空）一律拒绝（C2：不再对未知日历放行）。
 */
export function calendarRole(viewerId, access) {
  const me = String(viewerId || '');
  if (!me || !access) return '';
  if (String(access.ownerId || '') === me) return ROLE.OWNER;
  if (access.role === 'write') return ROLE.WRITE;
  if (access.role === 'read') return ROLE.READ;
  return '';
}

/** 共享日历上的动作判定。 */
export function decideCalendar({ viewerId, access, action }) {
  const role = calendarRole(viewerId, access);
  if (!role) return deny('not_member');
  if (!ALLOWED[role] || !ALLOWED[role].has(action)) {
    return deny(role === ROLE.READ ? 'role_read' : 'forbidden');
  }
  return allow();
}

/**
 * 共享日程（个人日历里通过参与者共享的日程）上的角色。
 * `event.organizer.uid` 是发起人；`event.participants` 是本地账号参与者数组，
 * 每项 `{ uid, perm: 'write'|'read', status: 'pending'|'accepted'|'declined' }`。
 * 待确认（pending）看不到内容；被拒（declined）不算参与人（G13）。
 */
export function eventRole(viewerId, event) {
  const me = String(viewerId || '');
  if (!me || !event) return '';
  if (event.organizer && String(event.organizer.uid || '') === me) return ROLE.OWNER;
  const list = Array.isArray(event.participants) ? event.participants : [];
  const hit = list.find((p) => p && String(p.uid || '') === me && p.status === 'accepted');
  if (!hit) return '';
  return hit.perm === 'write' ? ROLE.WRITE : ROLE.READ;
}

/** 只有外部邮箱 / 仅记录名字的参与者不影响共享判定（H4）。 */
export function isLocalAccountParticipant(p) {
  return Boolean(p && typeof p === 'object' && typeof p.uid === 'string' && p.uid.trim());
}

/**
 * 日程上的动作判定。
 *
 * `calendarAccess`：该日程所在日历的共享访问结果；传了就按共享日历口径走（规则的
 * 「共享日历下日程的权限跟日历权限档走，参与者以日历成员为准」）。
 * 不传则按共享日程口径（个人日历里的日程）判定。
 *
 * `changes`（可选）：本次编辑涉及的内容字段；含系列级字段时按 H1 只允许发起人。
 */
export function decideEvent({ viewerId, event, calendarAccess = null, action, changes = [] }) {
  if (action === ACTION.VIEW && !event) return deny('not_found');
  const role = calendarAccess
    ? calendarRole(viewerId, calendarAccess)
    : eventRole(viewerId, event);
  if (!role) return deny(calendarAccess ? 'not_member' : 'not_participant');
  if (!ALLOWED[role] || !ALLOWED[role].has(action)) {
    return deny(role === ROLE.READ ? 'role_read' : 'forbidden');
  }
  // H1：修改重复规则 / 结束日期 / 拆分系列，只允许发起人。
  if (action === ACTION.EDIT && role !== ROLE.OWNER && touchesRecurrence(changes)) {
    return deny('recurrence_owner_only');
  }
  return allow();
}

/** 哪些字段的改动属于「改重复规则 / 结束日期 / 拆分系列」（H1）。 */
const SERIES_FIELDS = new Set([
  'recurrence',
  'rrule',
  'rruleRaw',
  'lunarRule',
  'lunarInterval',
  'lunarUntil',
  'exdates',
  'overrides',
  'recurrenceId',
  'recurrenceRange',
  'split',
  'scope',
]);

export function touchesRecurrence(changes) {
  const list = Array.isArray(changes) ? changes : [];
  return list.some((k) => SERIES_FIELDS.has(String(k)));
}

/**
 * 跨日历移动（H3）。`from` / `to` 是日历访问结果（同 file-store 的 access 形状：
 * `{ ownerId, role }`；`isShared` 表示该日历当前是否被共享给其他已接受成员）。
 *
 * 规则：
 *   - 共享日历与其他日历之间任何方向都不允许移动（发起人与成员都不允许）。
 *   - 共享日程（个人日历中带其他本地账号参与人的日程）只能在发起人自己的个人日历之间移动。
 *   - 个人日程在个人日历之间移动不受本函数限制。
 */
export function decideMove({ viewerId, event, from, to }) {
  const me = String(viewerId || '');
  if (!me) return deny('not_authenticated');
  if (!from || !to) return deny('not_found');
  const fromShared = from.isShared === true || String(from.ownerId || '') !== me;
  const toShared = to.isShared === true || String(to.ownerId || '') !== me;
  if (fromShared || toShared) return deny('shared_calendar_move');
  // 个人日历之间：共享日程只有发起人能移；非发起人的参与者不能换日历（G4）。
  const organizer = event && event.organizer && String(event.organizer.uid || '');
  if (organizer && organizer !== me) return deny('not_organizer');
  if (event && eventRole(me, event) && eventRole(me, event) !== ROLE.OWNER) return deny('not_organizer');
  return allow();
}

/**
 * 可共享的日历（H8）：只有用户自建的普通事件日历。
 * 默认日历「我的日历」、任务日历、订阅日历、受保护的系统日历都不可共享。
 */
export function isShareableCalendar(calendar) {
  if (!calendar || typeof calendar !== 'object') return false;
  const id = String(calendar.id || '');
  if (!id || id === 'default' || id === 'tasks') return false;
  if (calendar.protected === true) return false;
  if (calendar.readOnly === true) return false;
  if (String(calendar.type || 'vevent') === 'vtodo') return false;
  if (calendar.subscriptionUrl || calendar.isSubscription) return false;
  return true;
}

/**
 * 共享日程降级判定（§3.4 / G13）：个人日历里的日程，失去最后一名其他本地账号参与者
 * （待确认或已接受，且不是发起人本人）后自动变个人日程。
 * 只有外部邮箱 / 仅记录名字不计入（H4）；共享日历下的日程永不降级（调用方传
 * `calendarAccess` 时不走本函数）。
 */
export function shouldStayShared(event) {
  const organizer = event && event.organizer ? String(event.organizer.uid || '') : '';
  const list = Array.isArray(event && event.participants) ? event.participants : [];
  return list.some((p) => {
    if (!isLocalAccountParticipant(p)) return false;
    if (String(p.uid) === organizer) return false;
    return p.status === 'pending' || p.status === 'accepted';
  });
}
