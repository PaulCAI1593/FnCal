#!/usr/bin/env node
/* 1.0.19 共享权限统一判定（app/lib/share-policy.mjs）单元测试。
 *
 * 覆盖规则表 §4.1 / §4.4 / §3 / G1 / G3 / G4 / G5 / G13 / G15 / H1 / H3 / H4 / H8。
 * 跑法（cwd = code）：node app/test/m110-share-policy.test.mjs
 */
import {
  ROLE,
  ACTION,
  calendarRole,
  decideCalendar,
  eventRole,
  decideEvent,
  decideMove,
  isShareableCalendar,
  shouldStayShared,
  isLocalAccountParticipant,
  touchesRecurrence,
} from '../lib/share-policy.mjs';
import { readFileSync } from 'node:fs';

const results = [];
let failures = 0;
function record(name, pass, detail = '') {
  results.push({ name, pass });
  if (!pass) failures += 1;
  console.log(`[${pass ? 'PASS' : 'FAIL'}] ${name}${detail ? ` | ${detail}` : ''}`);
}
const eq = (name, expected, actual) => record(name, expected === actual, `expected=${JSON.stringify(expected)} actual=${JSON.stringify(actual)}`);
const ok = (name, actual, detail = '') => record(name, Boolean(actual), detail);

const OWNER = 'u-owner';
const WRITE = 'u-write';
const READ = 'u-read';
const STRANGER = 'u-other';

const access = (viewer) => {
  if (viewer === OWNER) return { ownerId: OWNER, role: 'write' };
  if (viewer === WRITE) return { ownerId: OWNER, role: 'write' };
  if (viewer === READ) return { ownerId: OWNER, role: 'read' };
  return null;
};

/* ------------------------------ 角色判定 ------------------------------ */
eq('C1 本人日历是 owner', ROLE.OWNER, calendarRole(OWNER, access(OWNER)));
eq('C2 读写成员是 write', ROLE.WRITE, calendarRole(WRITE, access(WRITE)));
eq('C3 只读成员是 read', ROLE.READ, calendarRole(READ, access(READ)));
eq('C4 未知日历没有角色（C2 不放行）', '', calendarRole(STRANGER, access(STRANGER)));
eq('C5 空 viewer 不通过', '', calendarRole('', access(OWNER)));

/* ------------------------------ 日历动作矩阵 ------------------------------ */
const cal = (viewer, action) => decideCalendar({ viewerId: viewer, access: access(viewer), action });

for (const action of Object.values(ACTION)) {
  ok(`O 发起人允许 ${action}`, cal(OWNER, action).allowed);
}
for (const action of [ACTION.VIEW, ACTION.EDIT, ACTION.PREFERENCE, ACTION.LEAVE, ACTION.EXPORT]) {
  ok(`W 读写成员允许 ${action}`, cal(WRITE, action).allowed);
}
for (const action of [ACTION.CREATE, ACTION.DELETE, ACTION.MANAGE, ACTION.TRANSFER, ACTION.PARTICIPANTS]) {
  const r = cal(WRITE, action);
  ok(`W 读写成员禁止 ${action}`, !r.allowed && r.reason.length > 0, `reason=${r.reason}`);
}
for (const action of [ACTION.VIEW, ACTION.PREFERENCE, ACTION.LEAVE, ACTION.EXPORT]) {
  ok(`R 只读成员允许 ${action}`, cal(READ, action).allowed);
}
for (const action of [ACTION.EDIT, ACTION.CREATE, ACTION.DELETE, ACTION.MANAGE, ACTION.TRANSFER, ACTION.PARTICIPANTS]) {
  const r = cal(READ, action);
  ok(`R 只读成员禁止 ${action}`, !r.allowed && r.reason === 'role_read', `reason=${r.reason}`);
}
ok('S 非成员任何动作都被拒绝', !cal(STRANGER, ACTION.VIEW).allowed);
ok('S 非成员理由 not_member', cal(STRANGER, ACTION.VIEW).reason === 'not_member');

/* ------------------------------ 共享日历下的日程（H1） ------------------------------ */
const sharedCal = access(WRITE);
const ev1 = { id: 'e1', organizer: { uid: OWNER, name: '发起人' }, participants: [] };
const evDecide = (viewer, action, changes = []) =>
  decideEvent({ viewerId: viewer, event: ev1, calendarAccess: access(viewer), action, changes });

ok('E 读写成员可改内容（名称/时间）', evDecide(WRITE, ACTION.EDIT, ['title', 'start', 'end']).allowed);
ok('E 读写成员不可删除日程', !evDecide(WRITE, ACTION.DELETE).allowed);
ok('E 读写成员不可新建日程', !evDecide(WRITE, ACTION.CREATE).allowed);
ok('E 只读成员不可改内容', !evDecide(READ, ACTION.EDIT, ['title']).allowed);
ok('E 只读成员可查看', evDecide(READ, ACTION.VIEW).allowed);
ok('E 发起人可改内容与删除', evDecide(OWNER, ACTION.EDIT, ['title']).allowed && evDecide(OWNER, ACTION.DELETE).allowed);
{
  const r = evDecide(WRITE, ACTION.EDIT, ['recurrence']);
  ok('H1 读写成员改重复规则被拒', !r.allowed && r.reason === 'recurrence_owner_only', `reason=${r.reason}`);
  ok('H1 提前结束日期（lunarUntil）被拒', !evDecide(WRITE, ACTION.EDIT, ['lunarUntil']).allowed);
  ok('H1 拆分系列（split）被拒', !evDecide(WRITE, ACTION.EDIT, ['split']).allowed);
  ok('H1 改 overrides/exdates 被拒', !evDecide(WRITE, ACTION.EDIT, ['overrides']).allowed && !evDecide(WRITE, ACTION.EDIT, ['exdates']).allowed);
  ok('H1 发起人改重复规则允许', evDecide(OWNER, ACTION.EDIT, ['recurrence']).allowed);
  ok('H1 读写成员改单次内容允许', evDecide(WRITE, ACTION.EDIT, ['title', 'location']).allowed);
}
ok('touchesRecurrence 识别系列字段', touchesRecurrence(['title', 'recurrence']) && !touchesRecurrence(['title']));

/* ------------------------------ 共享日程（个人日历里的参与者） ------------------------------ */
const personal = {
  id: 'e2',
  organizer: { uid: OWNER, name: '发起人' },
  participants: [
    { uid: WRITE, name: '读写', perm: 'write', status: 'accepted' },
    { uid: READ, name: '只读', perm: 'read', status: 'accepted' },
    { uid: 'u-pending', name: '待确认', perm: 'write', status: 'pending' },
    { uid: 'u-declined', name: '已拒绝', perm: 'write', status: 'declined' },
    { name: '外部邮箱', email: 'a@example.com' },
  ],
};
eq('P1 发起人角色 owner', ROLE.OWNER, eventRole(OWNER, personal));
eq('P2 已接受读写参与人是 write', ROLE.WRITE, eventRole(WRITE, personal));
eq('P3 已接受只读参与人是 read', ROLE.READ, eventRole(READ, personal));
eq('P4 待确认参与人看不到内容', '', eventRole('u-pending', personal));
eq('P5 已拒绝参与人不算参与人', '', eventRole('u-declined', personal));
eq('P6 非参与人没有角色', '', eventRole(STRANGER, personal));

const pDecide = (viewer, action, changes = []) =>
  decideEvent({ viewerId: viewer, event: personal, calendarAccess: null, action, changes });

ok('P 读写参与人可编辑已有日程', pDecide(WRITE, ACTION.EDIT, ['title']).allowed);
ok('P 读写参与人不能删除', !pDecide(WRITE, ACTION.DELETE).allowed);
ok('P 读写参与人不能增删参与人', !pDecide(WRITE, ACTION.PARTICIPANTS).allowed);
ok('P 读写参与人不能交接', !pDecide(WRITE, ACTION.TRANSFER).allowed);
ok('P 只读参与人只能查看', pDecide(READ, ACTION.VIEW).allowed && !pDecide(READ, ACTION.EDIT, ['title']).allowed);
ok('P 只读参与人可设自己的视图偏好', pDecide(READ, ACTION.PREFERENCE).allowed);
ok('P 读写参与人可退出', pDecide(WRITE, ACTION.LEAVE).allowed);
ok('P 非参与人不能查看', !pDecide(STRANGER, ACTION.VIEW).allowed);
ok('P 待确认参与人不能查看', !pDecide('u-pending', ACTION.VIEW).allowed);
ok('P H1 读写参与人改重复规则被拒', !pDecide(WRITE, ACTION.EDIT, ['recurrence']).allowed);

/* ------------------------------ 跨日历移动（H3） ------------------------------ */
const own = { ownerId: OWNER, role: 'write' };
const ownSharedFlag = { ownerId: OWNER, role: 'write', isShared: true };
ok('M1 共享日历 → 个人日历被拒（发起人也不行）', !decideMove({ viewerId: OWNER, event: ev1, from: ownSharedFlag, to: own }).allowed);
ok('M2 个人日历 → 共享日历被拒', !decideMove({ viewerId: OWNER, event: ev1, from: own, to: ownSharedFlag }).allowed);
ok('M3 发起人自己的个人日历之间移动共享日程允许', decideMove({ viewerId: OWNER, event: personal, from: own, to: own }).allowed);
ok('M4 非发起人的读写参与人不能换日历', !decideMove({ viewerId: WRITE, event: personal, from: own, to: own }).allowed);
ok('M5 成员日历（非本人 ownerId）被拒', !decideMove({ viewerId: WRITE, event: ev1, from: own, to: { ownerId: 'u-x', role: 'write' } }).allowed);

/* ------------------------------ 可共享日历（H8 / G5） ------------------------------ */
ok('S1 自建普通事件日历可共享', isShareableCalendar({ id: 'c1', type: 'vevent', displayName: '工作' }));
ok('S2 默认日历不可共享', !isShareableCalendar({ id: 'default', type: 'vevent' }));
ok('S3 任务日历不可共享', !isShareableCalendar({ id: 'tasks', type: 'vevent' }));
ok('S4 vtodo 日历不可共享', !isShareableCalendar({ id: 'c2', type: 'vtodo' }));
ok('S5 订阅日历不可共享', !isShareableCalendar({ id: 'c3', type: 'vevent', subscriptionUrl: 'https://example.com/a.ics' }));
ok('S6 受保护日历不可共享', !isShareableCalendar({ id: 'c4', type: 'vevent', protected: true }));
ok('S7 空值不可共享', !isShareableCalendar(null));

/* ------------------------------ 共享日程降级（G13 / H4） ------------------------------ */
ok('D1 有已接受本地账号参与人 → 保持共享', shouldStayShared({ organizer: { uid: OWNER }, participants: [{ uid: WRITE, status: 'accepted' }] }));
ok('D2 只有待确认本地账号参与人也算', shouldStayShared({ organizer: { uid: OWNER }, participants: [{ uid: WRITE, status: 'pending' }] }));
ok('D3 只有外部邮箱不算', !shouldStayShared({ organizer: { uid: OWNER }, participants: [{ name: '外部', email: 'a@example.com' }] }));
ok('D4 只有灰色名字不算', !shouldStayShared({ organizer: { uid: OWNER }, participants: [{ name: '小王' }] }));
ok('D5 已拒绝不算', !shouldStayShared({ organizer: { uid: OWNER }, participants: [{ uid: WRITE, status: 'declined' }] }));
ok('D6 发起人自己不计入', !shouldStayShared({ organizer: { uid: OWNER }, participants: [{ uid: OWNER, status: 'accepted' }] }));
ok('D7 没有参与人 → 个人日程', !shouldStayShared({ organizer: { uid: OWNER }, participants: [] }));
ok('isLocalAccountParticipant 认 uid，不认外部邮箱/纯名字',
  isLocalAccountParticipant({ uid: 'u1' })
    && !isLocalAccountParticipant({ email: 'a@example.com' })
    && !isLocalAccountParticipant({ name: '小王' })
    && !isLocalAccountParticipant({ uid: '  ' }));

// 1.0.21 C1：生产入口统一导入判定库，不再各自内联角色规则。
const PRODUCERS = [
  '../api/kv.mjs',
  '../api/shares.mjs',
  '../api/calendars.mjs',
  '../api/attachments.mjs',
  '../lib/ai-store.mjs',
  '../store/file-store.mjs',
  '../dav/handler.mjs',
];
for (const rel of PRODUCERS) {
  const src = readFileSync(new URL(rel, import.meta.url), 'utf8');
  ok(`C1 生产入口导入 share-policy：${rel}`, /from '\.\.\/lib\/share-policy\.mjs'|from '\.\/share-policy\.mjs'/.test(src));
}
const kvSrc = readFileSync(new URL('../api/kv.mjs', import.meta.url), 'utf8');
const storeSrc = readFileSync(new URL('../store/file-store.mjs', import.meta.url), 'utf8');
const sharesSrc = readFileSync(new URL('../api/shares.mjs', import.meta.url), 'utf8');
const handlerSrc = readFileSync(new URL('../dav/handler.mjs', import.meta.url), 'utf8');
ok('C1 kv.mjs 不再内联只读档角色判断', !/access\.role === 'read'/.test(kvSrc));
ok('C1 file-store.mjs 不再内联角色拒绝', !/access\.role !== 'owner'|access\.role === 'read'/.test(storeSrc));
ok('C1 shares.mjs 不再内联 owner 角色判断', !/access\.role === 'owner'/.test(sharesSrc));
ok('C1 handler.mjs 不再对解析结果内联角色判断', !/access\.role/.test(handlerSrc));

const passed = results.length - failures;
console.log(`\nSUMMARY checks=${results.length} failed=${failures} passed=${passed}`);
if (failures > 0) process.exitCode = 1;
