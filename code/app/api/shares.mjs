// 1.0.0 P1：日历共享（邀请 / 接受 / 拒绝 / 权限管理）。
//
//   GET    /api/v1/users                            -> [{id, displayName}]（不含角色/密码）
//   GET    /api/v1/shares/invites                   -> {invites, count}
//   POST   /api/v1/shares/invites/<id>/accept       -> 写入发起人 meta.shares
//   POST   /api/v1/shares/invites/<id>/reject       -> 删除邀请文件
//   DELETE /api/v1/shares/invites/<id>              -> 发起人撤销未接受的邀请
//   POST   /api/v1/calendars/<id>/shares            -> {toUserId, role} 发邀请
//   GET    /api/v1/calendars/<id>/shares            -> {shares, pending}
//   PATCH  /api/v1/calendars/<id>/shares/<uid>      -> {role}
//   DELETE /api/v1/calendars/<id>/shares/<uid>      -> 收回共享
//   POST   /api/v1/calendars/<id>/share-transfer    -> {toUid} 发起日历交接（1.0.19 阶段 3 G7/G8）
//   POST   /api/v1/calendars/<id>/events/<uid>/share-transfer -> {toUid} 发起单个事件交接
//   GET    /api/v1/share-transfers?role=sender|receiver -> {transfers, count}
//   POST   /api/v1/share-transfers/<id>/accept      -> 接收方接受交接
//   POST   /api/v1/share-transfers/<id>/decline     -> 接收方拒绝交接
//   DELETE /api/v1/share-transfers/<id>             -> 发起方撤回交接
//
// 口径（任务书 §3/§4）：
//   - 数据不搬家：事件仍在发起人目录，接受方拿解析视图；
//   - 邀请单独存 `<root>/.invites/<toUserId>/<inviteId>.json`，接受后写入
//     发起人 `meta.shares` 并删除邀请文件；
//   - 只有发起人能邀请 / 改权限 / 收回；接受与拒绝只允许邀请接收人本人；
//   - 鉴权与 CSRF 在 api/index.mjs 统一做（读要会话，写要会话 + CSRF）。

import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';

import { currentContext } from '../lib/request-context.mjs';
import {
  ROLE, ACTION, calendarRole, decideCalendar, isShareableCalendar,
} from '../lib/share-policy.mjs';

const MAX_BODY_BYTES = 64 * 1024;
const ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
// 1.0.19 阶段 3 B4：邀请 id 不再用 `<toUserId>__<calendarId>`——不同发起人可以
// 拥有同名日历，两个发起人给同一用户发邀请会写到同一个文件上互相覆盖；而且超长 id
// 会被 128 字符的路径规则过滤掉，收件人看不到邀请。改为由 (发起人, 日历, 收件人)
// 哈希出的短 id：长度固定、只含安全字符，同名日历也不会撞。
const INVITE_ID_RE = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,200}$/;
function inviteIdFor(fromUserId, calendarId, toUserId) {
  const digest = createHash('sha256').update(`${fromUserId}\u0000${calendarId}\u0000${toUserId}`).digest('hex');
  return `inv-${digest.slice(0, 32)}`;
}
// 系统日历：每个用户各有一份同 id 集合，共享会撞路径，禁止。
const SYSTEM_CALENDARS = ['default', 'tasks'];

function json(res, status, body, headers = {}) {
  const payload = Buffer.from(JSON.stringify(body), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': payload.length,
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(payload);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) return resolve({});
      try {
        const parsed = JSON.parse(text);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
        resolve(parsed);
      } catch {
        reject(Object.assign(new Error('invalid json'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

// 1.0.0 P1 审查 M5：上游传入的权限只接受 read / write，其它值（含缺省）一律 400。
// 旧记录里的未知 perm 仍按只读处理，避免历史数据把整个列表打成 500。
function roleOf(value) {
  if (value === 'read' || value === 'write') return value;
  throw Object.assign(new Error('权限只能是只读（read）或读写（write）'), {
    status: 400,
    code: 'invalid_role',
  });
}

/** 读已有记录用：未知 perm 按只读（fail-closed）。 */
function storedRole(value) {
  return value === 'write' ? 'write' : 'read';
}

export function createSharesApi({ store, accounts = null, logger = null }) {
  function logEvent(event, detail = {}) {
    if (logger && typeof logger.event === 'function') logger.event(event, detail);
  }

  const invitesRoot = path.join(store.root, '.invites');
  const invitesDir = (userId) => path.join(invitesRoot, userId);
  const invitePath = (userId, inviteId) => path.join(invitesDir(userId), `${inviteId}.json`);

  function currentUserId() {
    const ctx = currentContext();
    return ctx && ctx.userId ? String(ctx.userId) : '';
  }

  async function accountById(userId) {
    // accounts.listPublic() 是异步的（返回 Promise）。
    const list = accounts && typeof accounts.listPublic === 'function' ? await accounts.listPublic() : [];
    return list.find((item) => item.id === userId) || null;
  }

  async function publicName(userId) {
    const account = await accountById(userId);
    return (account && (account.displayName || account.username)) || userId;
  }

  async function readInviteFile(userId, inviteId) {
    try {
      const raw = await fs.readFile(invitePath(userId, inviteId), 'utf8');
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || parsed.id !== inviteId) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  async function listInvites(userId) {
    let names = [];
    try {
      names = await fs.readdir(invitesDir(userId));
    } catch {
      return [];
    }
    const out = [];
    for (const name of names) {
      if (!name.toLowerCase().endsWith('.json')) continue;
      const inviteId = name.slice(0, -5);
      if (!INVITE_ID_RE.test(inviteId)) continue;
      const invite = await readInviteFile(userId, inviteId);
      if (!invite || invite.status !== 'pending') continue;
      out.push(invite);
    }
    out.sort((x, y) => String(y.createdAt || '').localeCompare(String(x.createdAt || '')));
    return out;
  }

  /** 发起人视角：扫所有收件人目录，找出「我发出、尚未被接受」的邀请。 */
  async function listPendingForCalendar(ownerId, calendarId) {
    let entries = [];
    try {
      entries = await fs.readdir(invitesRoot, { withFileTypes: true });
    } catch {
      return [];
    }
    const out = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const toUserId = entry.name;
      if (!ID_RE.test(toUserId)) continue;
      for (const invite of await listInvites(toUserId)) {
        if (invite.fromUserId !== ownerId || invite.calendarId !== calendarId) continue;
        out.push({
          inviteId: invite.id,
          toUserId,
          displayName: await publicName(toUserId),
          role: storedRole(invite.role),
          createdAt: invite.createdAt || '',
        });
      }
    }
    out.sort((x, y) => String(y.createdAt || '').localeCompare(String(x.createdAt || '')));
    return out;
  }

  /** 发起人撤销：按 inviteId 找到收件人目录里的文件，校验发起人后删除。 */
  async function revokeInvite(ownerId, inviteId) {
    let entries = [];
    try {
      entries = await fs.readdir(invitesRoot, { withFileTypes: true });
    } catch {
      return null;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || !ID_RE.test(entry.name)) continue;
      const invite = await readInviteFile(entry.name, inviteId);
      if (!invite || invite.fromUserId !== ownerId) continue;
      await removeInvite(entry.name, inviteId);
      return { invite, toUserId: entry.name };
    }
    return null;
  }

  async function writeInvite(userId, invite) {
    await fs.mkdir(invitesDir(userId), { recursive: true });
    const file = invitePath(userId, invite.id);
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(invite, null, 2), { encoding: 'utf8', mode: 0o600 });
    await fs.rename(tmp, file);
  }

  async function removeInvite(userId, inviteId) {
    try {
      await fs.unlink(invitePath(userId, inviteId));
      return true;
    } catch {
      return false;
    }
  }

  /** 发起人视角：拿到自己的 meta（不经过共享解析），校验 owner。 */
  async function ownerMeta(userId, calendarId) {
    const access = await store.resolveCalendarAccess(calendarId, userId);
    if (!access || calendarRole(userId, access) !== ROLE.OWNER) return null;
    // 注意参数顺序：readCalendarMeta(userId, calendarId)。
    return { access, meta: await store.readCalendarMeta(userId, calendarId) };
  }

  /* ---------- 1.0.19 阶段 6：供 MCP / 一次性审批页复用的共享操作 ---------- */
  function httpError(status, code, message) {
    return Object.assign(new Error(message), { status, code });
  }

  /** 被邀请人接受收到的共享日历邀请；返回与 HTTP 接口一致的响应体。 */
  async function acceptInvite(me, inviteId) {
    const invite = await readInviteFile(me, inviteId);
    if (!invite || invite.status !== 'pending') throw httpError(404, 'invite_not_found', '邀请已失效');
    const owner = await ownerMeta(invite.fromUserId, invite.calendarId);
    if (!owner) {
      await removeInvite(me, inviteId);
      throw httpError(404, 'calendar_not_found', '日历不存在或已收回了共享');
    }
    const ownerMetaValue = owner.meta || {};
    if (!isShareableCalendar({ ...ownerMetaValue, id: invite.calendarId })) {
      await removeInvite(me, inviteId);
      throw httpError(400, 'calendar_not_shareable', '该日历不支持共享');
    }
    const acceptedRole = storedRole(invite.role);
    const acceptedName = await publicName(me);
    const updated = await store.mutateCalendarMeta(invite.calendarId, invite.fromUserId, (meta) => {
      const current = Array.isArray(meta.shares) ? meta.shares.slice() : [];
      const next = current.filter((item) => item.uid !== me);
      next.push({ uid: me, perm: acceptedRole, name: acceptedName });
      return { ...meta, shares: next };
    });
    if (!updated) {
      await removeInvite(me, inviteId);
      throw httpError(404, 'calendar_not_found', '日历不存在或已收回了共享');
    }
    await removeInvite(me, inviteId);
    await store.syncCalendarMemberParticipants(invite.calendarId, invite.fromUserId);
    await store.notifyUser(invite.fromUserId, {
      type: 'invite_accepted', actorId: me, actorName: await publicName(me),
      calendarId: invite.calendarId, calendarName: invite.calendarName || invite.calendarId, role: acceptedRole,
    });
    logEvent('share-invite-accepted', {
      inviteId, calendarId: invite.calendarId, ownerId: invite.fromUserId, toUserId: me, role: acceptedRole,
    });
    return { ok: true, accepted: true, calendarId: invite.calendarId, role: acceptedRole };
  }

  /** 被邀请人拒绝收到的共享日历邀请。 */
  async function rejectInvite(me, inviteId) {
    const invite = await readInviteFile(me, inviteId);
    if (!invite || invite.status !== 'pending') throw httpError(404, 'invite_not_found', '邀请已失效');
    await removeInvite(me, inviteId);
    await store.notifyUser(invite.fromUserId, {
      type: 'invite_rejected', actorId: me, actorName: await publicName(me),
      calendarId: invite.calendarId, calendarName: invite.calendarName || invite.calendarId,
    });
    logEvent('share-invite-rejected', { inviteId, calendarId: invite.calendarId, toUserId: me });
    return { ok: true, rejected: true };
  }

  /** 发起人向其他用户发出共享日历邀请；返回 { invite: {id,toUserId,role,status} }。 */
  async function sendInvite(me, calendarId, input = {}) {
    const owner = await ownerMeta(me, calendarId);
    if (!owner) throw httpError(404, 'not_found', '日历不存在');
    const meta = owner.meta || {};
    if (!isShareableCalendar({ ...meta, id: calendarId })) {
      throw httpError(400, 'calendar_not_shareable',
        SYSTEM_CALENDARS.includes(calendarId) ? '系统日历不支持共享' : '该日历不支持共享');
    }
    const toUserId = String(input.toUserId || '');
    const role = roleOf(input.role);
    if (!ID_RE.test(toUserId)) throw httpError(400, 'invalid_user', '请选择要共享的用户');
    if (toUserId === me) throw httpError(400, 'invalid_user', '不能共享给自己');
    if (!(await accountById(toUserId))) throw httpError(404, 'user_not_found', '用户不存在');
    const shares = Array.isArray(meta.shares) ? meta.shares : [];
    if (shares.some((item) => item.uid === toUserId)) {
      throw httpError(409, 'already_shared', '该日历已共享给此用户');
    }
    const existing = await listInvites(toUserId);
    if (existing.some((invite) => invite.calendarId === calendarId && invite.fromUserId === me)) {
      throw httpError(409, 'invite_pending', '已向该用户发出邀请，等待接受');
    }
    const invite = {
      id: inviteIdFor(me, calendarId, toUserId),
      kind: 'calendar',
      calendarId,
      calendarName: meta.displayName,
      calendarColor: meta.color,
      fromUserId: me,
      fromName: await publicName(me),
      role,
      status: 'pending',
      createdAt: new Date().toISOString(),
    };
    await writeInvite(toUserId, invite);
    logEvent('share-invite-sent', { inviteId: invite.id, calendarId, fromUserId: me, toUserId, role });
    return { invite: { id: invite.id, toUserId, role, status: 'pending' }, calendarId };
  }

  /** 发起人移除某个成员；权限与对象有效性沿用 HTTP 接口口径。 */
  async function removeMember(me, calendarId, targetUid) {
    if (!ID_RE.test(calendarId)) throw httpError(400, 'invalid_id', '日历 id 不合法');
    if (!ID_RE.test(targetUid)) throw httpError(400, 'invalid_id', '用户 id 不合法');
    if (targetUid === me) throw httpError(409, 'owner_cannot_leave', '发起人不能退出共享日历，请先交接或删除该日历');
    const owner = await ownerMeta(me, calendarId);
    if (!owner) {
      const access = await store.resolveCalendarAccess(calendarId, me);
      if (!access) throw httpError(404, 'not_found', '日历不存在');
      throw httpError(403, 'calendar_forbidden', '只有日历发起人可以管理共享');
    }
    const updated = await store.mutateCalendarMeta(calendarId, me, (current) => {
      const list = Array.isArray(current.shares) ? current.shares.slice() : [];
      const next = list.filter((item) => item.uid !== targetUid);
      if (next.length === list.length) {
        throw Object.assign(new Error('该用户不在共享名单里'), { status: 404, code: 'share_not_found' });
      }
      return { ...current, shares: next };
    });
    if (!updated) throw httpError(404, 'not_found', '日历不存在');
    await store.invalidateShareTransfers({ kind: 'calendar', calendarId, fromUserId: me, toUserId: targetUid });
    await store.removeCalendarMemberParticipants(calendarId, me, targetUid);
    await store.notifyUser(targetUid, {
      type: 'share_removed', actorId: me, actorName: await publicName(me),
      calendarId, calendarName: (updated && updated.displayName) || calendarId,
    });
    await store.clearSharedViewPrefs(targetUid, { calendarId }).catch(() => {});
    logEvent('share-revoked', { calendarId, uid: targetUid });
    return { ok: true, revoked: true };
  }

  async function accountNameOf(userId) {
    const account = await accountById(userId);
    return (account && (account.displayName || account.username)) || '';
  }

  /** 被交接人接受收到的发起人交接请求（日历/日程）。 */
  async function acceptTransfer(me, id) {
    const record = await store.getShareTransfer(id);
    if (!record || record.status !== 'pending') throw httpError(404, 'transfer_not_found', '交接请求不存在或已失效');
    if (record.toUserId !== me) throw httpError(403, 'forbidden', '只有被交接人可以处理该请求');
    return store.acceptShareTransfer(id, me, {
      oldOwnerName: await accountNameOf(record.fromUserId),
      newOwnerName: await accountNameOf(me),
    });
  }

  /** 被交接人拒绝收到的发起人交接请求。 */
  async function declineTransfer(me, id) {
    return store.declineShareTransfer(id, me, { actorName: await accountNameOf(me) });
  }

  async function handleUsers(req, res) {
    if (req.method !== 'GET') return json(res, 405, { ok: false, code: 'method_not_allowed' });
    const me = currentUserId();
    const list = accounts && typeof accounts.listPublic === 'function' ? await accounts.listPublic() : [];
    const users = list
      .filter((item) => item && item.id && item.id !== me && item.disabled !== true)
      .map((item) => ({ id: item.id, displayName: item.displayName || item.username || item.id }));
    return json(res, 200, { ok: true, users });
  }

  async function handleInvites(req, res, url) {
    const me = currentUserId();
    if (!me) return json(res, 401, { ok: false, code: 'unauthorized', message: '请先登录' });

    // GET /api/v1/shares/invites
    if (url.pathname === '/api/v1/shares/invites') {
      if (req.method !== 'GET') return json(res, 405, { ok: false, code: 'method_not_allowed' });
      const invites = (await listInvites(me)).map((invite) => ({
        ...invite,
        // 1.0.21 B2：条目补 inviteId（与 id 同值，保留 id 兼容旧调用方）。
        inviteId: invite.id,
        // 1.0.19 阶段 3 C1：列表与接受、发起人待确认列表共用 storedRole（未知 role 按只读）。
        role: storedRole(invite.role),
      }));
      return json(res, 200, { ok: true, invites, count: invites.length });
    }

    const rest = url.pathname.slice('/api/v1/shares/invites/'.length);
    const parts = rest.split('/').filter(Boolean);

    // DELETE /api/v1/shares/invites/<id>：发起人撤销尚未被接受的邀请。
    if (parts.length === 1 && req.method === 'DELETE') {
      if (!INVITE_ID_RE.test(parts[0])) return json(res, 400, { ok: false, code: 'invalid_id' });
      const revoked = await revokeInvite(me, parts[0]);
      if (!revoked) {
        return json(res, 404, { ok: false, code: 'invite_not_found', message: '邀请不存在或已被处理' });
      }
      logEvent('share-invite-revoked', {
        inviteId: parts[0], calendarId: revoked.invite.calendarId, fromUserId: me, toUserId: revoked.toUserId,
      });
      // 1.0.19 阶段 4（G10）：发起人撤回邀请 → 通知收件人。
      await store.notifyUser(revoked.toUserId, {
        type: 'invite_revoked', actorId: me, actorName: await publicName(me),
        calendarId: revoked.invite.calendarId, calendarName: revoked.invite.calendarName || revoked.invite.calendarId,
      });
      return json(res, 200, { ok: true, revoked: true, inviteId: parts[0], toUserId: revoked.toUserId });
    }

    if (parts.length !== 2 || !INVITE_ID_RE.test(parts[0])) {
      return json(res, 404, { ok: false, code: 'not_found', message: '接口不存在' });
    }
    const [inviteId, action] = parts;
    if (req.method !== 'POST') return json(res, 405, { ok: false, code: 'method_not_allowed' });

    const invite = await readInviteFile(me, inviteId);
    if (!invite || invite.status !== 'pending') {
      return json(res, 404, { ok: false, code: 'invite_not_found', message: '邀请已失效' });
    }

    if (action === 'reject') {
      return json(res, 200, await rejectInvite(me, inviteId));
    }
    if (action !== 'accept') {
      return json(res, 404, { ok: false, code: 'not_found', message: '接口不存在' });
    }
    return json(res, 200, await acceptInvite(me, inviteId));
  }

  /** /api/v1/calendars/<id>/shares[/<uid>] */
  async function handleCalendarShares(req, res, url) {
    const me = currentUserId();
    if (!me) return json(res, 401, { ok: false, code: 'unauthorized', message: '请先登录' });
    const match = /^\/api\/v1\/calendars\/([^/]+)\/shares(?:\/([^/]+))?\/?$/.exec(url.pathname);
    if (!match) return json(res, 404, { ok: false, code: 'not_found', message: '接口不存在' });
    // 1.0.0 P1 审查 H1：非法百分号编码（如 %E0%A4%A）会让 decodeURIComponent
    // 抛 URIError，必须自己回 400，不能冒到进程级。
    let calendarId;
    let targetUid;
    try {
      calendarId = decodeURIComponent(match[1]);
      targetUid = match[2] ? decodeURIComponent(match[2]) : '';
    } catch {
      return json(res, 400, { ok: false, code: 'invalid_id', message: '日历 id 编码不合法' });
    }
    if (!ID_RE.test(calendarId)) return json(res, 400, { ok: false, code: 'invalid_id' });

    const access = await store.resolveCalendarAccess(calendarId, me);
    if (!access) return json(res, 404, { ok: false, code: 'not_found', message: '日历不存在' });
    const isOwner = calendarRole(me, access) === ROLE.OWNER;
    // 1.0.19 阶段 3 H6：成员主动退出——等价发起人移除本人。
    // G9：发起人不能退出自己的共享对象（只能交接或删除）。
    if (!isOwner && targetUid && targetUid === me) {
      if (req.method !== 'DELETE') {
        return json(res, 405, { ok: false, code: 'method_not_allowed' });
      }
      const ownerUid = access.ownerId;
      const left = await store.mutateCalendarMeta(calendarId, ownerUid, (current) => {
        const list = Array.isArray(current.shares) ? current.shares.slice() : [];
        const next = list.filter((item) => item.uid !== me);
        if (next.length === list.length) {
          throw Object.assign(new Error('该用户不在共享名单里'), { status: 404, code: 'share_not_found' });
        }
        return { ...current, shares: next };
      });
      if (!left) return json(res, 404, { ok: false, code: 'not_found', message: '日历不存在' });
      // 1.0.19 G7：成员退出 → 指向该成员的待处理交接失效。
      await store.invalidateShareTransfers({ kind: 'calendar', calendarId, fromUserId: ownerUid, toUserId: me });
      // 1.0.19 G2/G13：成员退出 → 从该日历全部日程摘除其参与者行。
      await store.removeCalendarMemberParticipants(calendarId, ownerUid, me);
      // 1.0.19 阶段 4（H6/G10/G14）：成员退出 → 通知发起人，并清退出者本地视图偏好。
      await store.notifyUser(ownerUid, {
        type: 'member_left', actorId: me, actorName: await publicName(me),
        calendarId, calendarName: (left && left.displayName) || calendarId, role: access.role,
      });
      await store.clearSharedViewPrefs(me, { calendarId }).catch(() => {});
      logEvent('share-left', { calendarId, uid: me });
      return json(res, 200, { ok: true, left: true, calendarId });
    }
    if (!isOwner) {
      return json(res, 403, { ok: false, code: 'calendar_forbidden', message: '只有日历发起人可以管理共享' });
    }
    const owner = await ownerMeta(me, calendarId);
    if (!owner) return json(res, 404, { ok: false, code: 'not_found', message: '日历不存在' });
    const meta = owner.meta;
    const shares = Array.isArray(meta.shares) ? meta.shares.slice() : [];
    // 1.0.0 P1：系统日历（default / tasks）每个用户都有自己的同名集合，
    // 共享会撞 CalDAV 集合路径与前端 id，直接拒绝。
    // 1.0.19 阶段 3 B6 / H8：只有用户自建的普通事件日历可共享；订阅日历、
    // 任务日历（vtodo）、只读日历都不能共享。
    const notShareable = !isShareableCalendar({ ...meta, id: calendarId });
    if (notShareable && req.method === 'POST' && !targetUid) {
      return json(res, 400, {
        ok: false,
        code: 'calendar_not_shareable',
        message: SYSTEM_CALENDARS.includes(calendarId) ? '系统日历不支持共享' : '该日历不支持共享',
      });
    }

    if (!targetUid) {
      if (req.method === 'GET') {
        const listed = [];
        for (const item of shares) {
          listed.push({ uid: item.uid, role: storedRole(item.perm), displayName: await publicName(item.uid) });
        }
        // 1.0.0 P1 补口：发起人要能看到「已发出、对方还没接受」的邀请（刷新后仍在）。
        const pending = await listPendingForCalendar(me, calendarId);
        return json(res, 200, { ok: true, shares: listed, pending });
      }
      if (req.method !== 'POST') return json(res, 405, { ok: false, code: 'method_not_allowed' });
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        return json(res, err.status || 400, { ok: false, code: 'invalid_request', message: '请求内容不合法' });
      }
      const sent = await sendInvite(me, calendarId, body);
      return json(res, 201, { ok: true, invite: sent.invite });
    }

    if (!ID_RE.test(targetUid)) return json(res, 400, { ok: false, code: 'invalid_id' });
    // 1.0.19 阶段 3 G9：发起人不能退出自己的共享对象，只能先交接或删除。
    if (req.method === 'DELETE' && targetUid === me) {
      return json(res, 409, {
        ok: false,
        code: 'owner_cannot_leave',
        message: '发起人不能退出共享日历，请先交接或删除该日历',
      });
    }
    if (req.method === 'PATCH') {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        return json(res, err.status || 400, { ok: false, code: 'invalid_request', message: '请求内容不合法' });
      }
      const role = roleOf(body.role);
      if (!shares.some((item) => item.uid === targetUid)) {
        return json(res, 404, { ok: false, code: 'share_not_found', message: '该用户不在共享名单里' });
      }
      // 1.0.0 P1 审查 H2：改权限与移除也走队列内读改写。
      const updated = await store.mutateCalendarMeta(calendarId, me, (current) => {
        const list = Array.isArray(current.shares) ? current.shares.slice() : [];
        if (!list.some((item) => item.uid === targetUid)) {
          throw Object.assign(new Error('该用户不在共享名单里'), { status: 404, code: 'share_not_found' });
        }
        return {
          ...current,
          shares: list.map((item) => (item.uid === targetUid ? { uid: targetUid, perm: role } : item)),
        };
      });
      if (!updated) return json(res, 404, { ok: false, code: 'not_found', message: '日历不存在' });
      // 1.0.19 G2：成员权限档变化 → 已有日程里的锁定参与者权限同步更新。
      await store.syncCalendarMemberParticipants(calendarId, me);
      // 1.0.19 阶段 4（G10）：改权限 → 通知成员。
      await store.notifyUser(targetUid, {
        type: 'role_changed', actorId: me, actorName: await publicName(me),
        calendarId, calendarName: (updated && updated.displayName) || calendarId, role,
      });
      logEvent('share-role-updated', { calendarId, uid: targetUid, role });
      return json(res, 200, { ok: true, uid: targetUid, role });
    }
    if (req.method === 'DELETE') {
      return json(res, 200, await removeMember(me, calendarId, targetUid));
    }
    return json(res, 405, { ok: false, code: 'method_not_allowed' });
  }

  async function handle(req, res, url) {
    // 1.0.0 P1 审查 H1：任何抛出都必须变成 JSON 响应。旧实现里异常冒到
    // api/index.mjs 的调用点会造成连接悬空；这里统一兜底并记录事件。
    try {
      return await dispatch(req, res, url);
    } catch (err) {
      if (res.headersSent || res.writableEnded) return undefined;
      const status = Number(err && err.status) >= 400 ? Number(err.status) : 500;
      const code = (err && err.code) || 'internal_error';
      // 校验类 4xx 是有意的拒绝（如 invalid_role），不当成处理器故障记事件。
      if (status >= 500) logEvent('shares_handler_failed', { status, code, error: err && err.message });
      return json(res, status, {
        ok: false,
        code,
        message: status >= 500 ? '服务器内部错误' : String((err && err.message) || '请求失败'),
      });
    }
  }

  /** 1.0.19 阶段 3 G7/G8：交接请求。 */
  async function handleShareTransfers(req, res, url) {
    const me = currentUserId();
    if (!me) return json(res, 401, { ok: false, code: 'unauthorized', message: '请先登录' });
    const pathname = url.pathname;

    const calendarMatch = /^\/api\/v1\/calendars\/([^/]+)\/share-transfer\/?$/.exec(pathname);
    const eventMatch = /^\/api\/v1\/calendars\/([^/]+)\/events\/([^/]+)\/share-transfer\/?$/.exec(pathname);
    if (calendarMatch || eventMatch) {
      if (req.method !== 'POST') return json(res, 405, { ok: false, code: 'method_not_allowed' });
      let calendarId = '';
      let uid = '';
      try {
        calendarId = decodeURIComponent((calendarMatch || eventMatch)[1]);
        if (eventMatch) uid = decodeURIComponent(eventMatch[2]);
      } catch {
        return json(res, 400, { ok: false, code: 'invalid_id', message: '日历 id 编码不合法' });
      }
      if (!ID_RE.test(calendarId)) return json(res, 400, { ok: false, code: 'invalid_id' });
      const access = await store.resolveCalendarAccess(calendarId, me);
      if (!access) return json(res, 404, { ok: false, code: 'not_found', message: '日历不存在' });
      if (!decideCalendar({ viewerId: me, access, action: ACTION.TRANSFER }).allowed) {
        return json(res, 403, { ok: false, code: 'calendar_forbidden', message: '只有发起人可以交接' });
      }
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        return json(res, err.status || 400, { ok: false, code: 'invalid_request', message: '请求内容不合法' });
      }
      const toUid = String(body.toUid || body.toUserId || '');
      if (!ID_RE.test(toUid)) return json(res, 400, { ok: false, code: 'invalid_user', message: '请选择要交接的用户' });
      if (toUid === me) return json(res, 400, { ok: false, code: 'invalid_user', message: '不能交接给自己' });
      if (!(await accountById(toUid))) return json(res, 404, { ok: false, code: 'user_not_found', message: '用户不存在' });
      const record = await store.createShareTransfer({
        kind: eventMatch ? 'event' : 'calendar',
        calendarId,
        uid,
        fromUserId: me,
        toUserId: toUid,
      });
      return json(res, 201, { ok: true, transferId: record.id, transfer: record });
    }

    if (pathname === '/api/v1/share-transfers' || pathname === '/api/v1/share-transfers/') {
      if (req.method !== 'GET') return json(res, 405, { ok: false, code: 'method_not_allowed' });
      const role = url.searchParams.get('role') === 'sender' ? 'sender' : 'receiver';
      const transfers = await store.listShareTransfers(me, role);
      return json(res, 200, { ok: true, role, transfers, count: transfers.length });
    }

    const match = /^\/api\/v1\/share-transfers\/([^/]+)(?:\/(accept|decline))?\/?$/.exec(pathname);
    if (!match) return json(res, 404, { ok: false, code: 'not_found', message: '接口不存在' });
    let id = '';
    try {
      id = decodeURIComponent(match[1]);
    } catch {
      return json(res, 400, { ok: false, code: 'invalid_id' });
    }
    const action = match[2];
    if (!action) {
      if (req.method !== 'DELETE') return json(res, 405, { ok: false, code: 'method_not_allowed' });
      return json(res, 200, await store.withdrawShareTransfer(id, me, { actorName: await publicName(me) }));
    }
    if (req.method !== 'POST') return json(res, 405, { ok: false, code: 'method_not_allowed' });
    if (action === 'decline') {
      return json(res, 200, await store.declineShareTransfer(id, me, { actorName: await publicName(me) }));
    }
    const record = await store.getShareTransfer(id);
    if (!record || record.status !== 'pending') {
      return json(res, 404, { ok: false, code: 'transfer_not_found', message: '交接请求不存在或已失效' });
    }
    const oldOwner = await accountById(record.fromUserId);
    const newOwner = await accountById(me);
    const result = await store.acceptShareTransfer(id, me, {
      oldOwnerName: (oldOwner && (oldOwner.displayName || oldOwner.username)) || '',
      newOwnerName: (newOwner && (newOwner.displayName || newOwner.username)) || '',
    });
    return json(res, 200, result);
  }

  async function dispatch(req, res, url) {
    const pathname = url.pathname;
    if (pathname === '/api/v1/users') return handleUsers(req, res);
    if (pathname === '/api/v1/notifications' || pathname.startsWith('/api/v1/notifications/')) {
      return handleNotifications(req, res, url);
    }
    if (pathname === '/api/v1/shares/invites' || pathname.startsWith('/api/v1/shares/invites/')) {
      return handleInvites(req, res, url);
    }
    if (pathname === '/api/v1/share-transfers'
      || pathname.startsWith('/api/v1/share-transfers/')
      || /^\/api\/v1\/calendars\/[^/]+\/share-transfer\/?$/.test(pathname)
      || /^\/api\/v1\/calendars\/[^/]+\/events\/[^/]+\/share-transfer\/?$/.test(pathname)) {
      return handleShareTransfers(req, res, url);
    }
    if (/^\/api\/v1\/calendars\/[^/]+\/shares(\/|$)/.test(pathname)) {
      return handleCalendarShares(req, res, url);
    }
    if (/^\/api\/v1\/shared-events\/[^/]+\/(leave|decline)\/?$/.test(pathname)) {
      return handleSharedEventParticipant(req, res, url);
    }
    return json(res, 404, { ok: false, code: 'not_found', message: '接口不存在' });
  }

  /**
   * 1.0.19 G13/H6：共享日程参与人主动退出与待确认受邀人拒绝。
   *   POST /api/v1/shared-events/<uid>/leave
   *   POST /api/v1/shared-events/<uid>/decline
   */
  async function handleSharedEventParticipant(req, res, url) {
    const me = currentUserId();
    if (!me) return json(res, 401, { ok: false, code: 'unauthorized', message: '请先登录' });
    if (req.method !== 'POST') return json(res, 405, { ok: false, code: 'method_not_allowed' });
    const match = /^\/api\/v1\/shared-events\/([^/]+)\/(leave|decline)\/?$/.exec(url.pathname);
    let uid = '';
    try {
      uid = decodeURIComponent(match[1]);
    } catch {
      return json(res, 400, { ok: false, code: 'invalid_id', message: '日程 id 编码不合法' });
    }
    const result = await store.changeSharedEventParticipant(me, uid, match[2]);
    logEvent('shared-event-participant', {
      action: match[2], uid, ownerId: result.ownerId, calendarId: result.calendarId, downgraded: result.downgraded,
    });
    return json(res, 200, result);
  }

  /**
   * 1.0.19 阶段 4（G10/G11）：最小通知存储接口。
   *   GET  /api/v1/notifications           → { ok, notifications, count, unread }
   *   POST /api/v1/notifications/read      body { all: true } 或 { ids: [...] }
   *   POST /api/v1/notifications/<id>/read
   */
  async function handleNotifications(req, res, url) {
    const me = currentUserId();
    if (!me) return json(res, 401, { ok: false, code: 'unauthorized', message: '请先登录' });
    const pathname = url.pathname;
    if (pathname === '/api/v1/notifications' || pathname === '/api/v1/notifications/') {
      if (req.method !== 'GET') return json(res, 405, { ok: false, code: 'method_not_allowed' });
      const notifications = await store.listNotifications(me);
      return json(res, 200, {
        ok: true, notifications, count: notifications.length,
        unread: notifications.filter((item) => item.read !== true).length,
      });
    }
    if (req.method !== 'POST') return json(res, 405, { ok: false, code: 'method_not_allowed' });
    if (pathname === '/api/v1/notifications/read' || pathname === '/api/v1/notifications/read/') {
      let body = {};
      try {
        body = await readJsonBody(req);
      } catch (err) {
        return json(res, err.status || 400, { ok: false, code: 'invalid_request', message: '请求内容不合法' });
      }
      const options = body && body.all === true
        ? { all: true }
        : { ids: Array.isArray(body && body.ids) ? body.ids.filter((item) => typeof item === 'string').slice(0, 200) : [] };
      const result = await store.markNotificationsRead(me, options);
      return json(res, 200, { ok: true, ...result });
    }
    const pathRead = /^\/api\/v1\/notifications\/([^/]+)\/read\/?$/.exec(pathname);
    if (pathRead) {
      let id = '';
      try {
        id = decodeURIComponent(pathRead[1]);
      } catch {
        return json(res, 400, { ok: false, code: 'invalid_id' });
      }
      const result = await store.markNotificationsRead(me, { ids: [id] });
      if (!result.updated) return json(res, 404, { ok: false, code: 'notification_not_found', message: '通知不存在或已读' });
      return json(res, 200, { ok: true, ...result });
    }
    return json(res, 404, { ok: false, code: 'not_found', message: '接口不存在' });
  }

  // 1.0.19 阶段 6：MCP 待处理列表 / 审批页复用同一套共享操作。
  return {
    handle, listInvites, acceptInvite, rejectInvite, sendInvite, removeMember,
    acceptTransfer, declineTransfer, publicName, listPendingForCalendar,
  };
}
