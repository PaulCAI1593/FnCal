#!/usr/bin/env node
/**
 * 1.0.19 阶段 3：共享日历的邀请 id、未知权限、主动退出与不可共享日历。
 *
 * 覆盖：
 *   B4  两位发起人拥有同名日历（同 id）时，给同一收件人的邀请 id 不再相撞；
 *       邀请 id 只由哈希组成、长度固定（不会因长用户名被路径规则过滤掉）；
 *   C1  历史邀请里未知 role：列表与接受都按只读处理（旧实现在接受响应里 400）；
 *   H6  成员主动退出（DELETE /calendars/<id>/shares/<自己>）；退出后失去访问；
 *   G9  发起人不能退出自己的共享日历 → 409 owner_cannot_leave；
 *   H5  不能邀请自己、已是成员不能邀请、被拒后可重新邀请、撤回待确认邀请；
 *   H8  订阅日历与任务日历不能共享 → 400 calendar_not_shareable。
 *
 * 用法（cwd = code）：node app/test/m113-share-stage3-invite-leave.test.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { testTmp } from './_tmp.mjs';

const TMP = testTmp('tmp-113-share');
fs.rmSync(TMP, { recursive: true, force: true });
fs.mkdirSync(TMP, { recursive: true });
process.env.TRIM_PKGVAR = TMP;
process.env.CALDAV_ADMIN_PASSWORD = 'admin-pass-123';
process.env.CALDAV_USER = 'admin';
process.env.CALDAV_AUTH = 'on';
process.env.FNCAL_BCRYPT_ROUNDS = '10';

const { createApp, resolveConfig } = await import('../server.mjs');
const { runWithContext } = await import('../lib/request-context.mjs');

let failures = 0;
function record(name, expected, actual, pass, detail = '') {
  if (!pass) failures += 1;
  console.log(`[${pass ? 'PASS' : 'FAIL'}] ${name} | expected=${expected} actual=${actual}${detail ? ` | ${detail}` : ''}`);
}
const eq = (name, expected, actual, detail = '') => record(name, expected, actual, expected === actual, detail);
const ok = (name, value, detail = '') => record(name, true, Boolean(value), Boolean(value), detail);

const app = await createApp(resolveConfig(process.env));
const server = app.server || http.createServer((req, res) => app.handleRequest(req, res, { gateway: false }));
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const BASE = `http://127.0.0.1:${server.address().port}`;

async function raw(p, { method = 'GET', body = undefined, cookie = '', csrf = '', headers = {} } = {}) {
  const init = { method, redirect: 'manual', headers: { ...headers } };
  if (cookie) init.headers.cookie = cookie;
  if (csrf) init.headers['x-csrf-token'] = csrf;
  if (body !== undefined) {
    init.headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const res = await fetch(`${BASE}${p}`, init);
  const text = await res.text();
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = null;
  }
  return { status: res.status, text, body: parsed };
}

async function login(username, password) {
  const res = await fetch(`${BASE}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  const body = await res.json();
  const cookies = (res.headers.getSetCookie ? res.headers.getSetCookie() : []).map((item) => item.split(';')[0]).join('; ');
  return { status: res.status, body, cookie: cookies, csrf: body.csrf || '' };
}

const admin = await login('admin', 'admin-pass-123');
eq('管理员登录', 200, admin.status);
const accountsList = await app.accounts.listPublic();
const adminId = accountsList.find((item) => item.role === 'admin').id;

async function mkUser(username, displayName) {
  const mk = await raw('/api/v1/admin/users', {
    method: 'POST', cookie: admin.cookie, csrf: admin.csrf,
    body: { username, displayName, password: `${username}-pass-12345`, role: 'user' },
  });
  return { id: mk.body && mk.body.user && mk.body.user.id, mk };
}
const bobInfo = await mkUser('bob113', '鲍勃');
const carolInfo = await mkUser('carol113', '卡罗尔');
const bobId = bobInfo.id;
const carolId = carolInfo.id;
ok('创建 bob113', bobId);
ok('创建 carol113', carolId);
const bob = await login('bob113', 'bob113-pass-12345');
const carol = await login('carol113', 'carol113-pass-12345');
eq('bob113 登录', 200, bob.status);
eq('carol113 登录', 200, carol.status);

// —— B4：两位发起人拥有同名（同 id）日历 ——
const calA = await runWithContext({ userId: adminId }, () => app.store.createCalendar('work', { displayName: '团队工作' }));
const calB = await runWithContext({ userId: bobId }, () => app.store.createCalendar('work', { displayName: '鲍勃工作' }));
ok('A 建 work 日历', calA);
ok('B 建同名 work 日历', calB);

const invA = await raw('/api/v1/calendars/work/shares', {
  method: 'POST', cookie: admin.cookie, csrf: admin.csrf, body: { toUserId: carolId, role: 'write' },
});
eq('A 邀请 carol → 201', 201, invA.status);
const invB = await raw('/api/v1/calendars/work/shares', {
  method: 'POST', cookie: bob.cookie, csrf: bob.csrf, body: { toUserId: carolId, role: 'read' },
});
eq('B 邀请 carol（同名日历）→ 201', 201, invB.status);
const idA = invA.body && invA.body.invite && invA.body.invite.id;
const idB = invB.body && invB.body.invite && invB.body.invite.id;
ok('A 的邀请 id 是短哈希', typeof idA === 'string' && /^inv-[a-f0-9]{32}$/.test(idA) && idA.length <= 128, `idA=${idA}`);
ok('B 的邀请 id 与 A 不同（不再相撞）', idB && idA && idB !== idA, `idA=${idA} idB=${idB}`);

const inbox1 = await raw('/api/v1/shares/invites', { cookie: carol.cookie });
eq('carol 收件箱 200', 200, inbox1.status);
eq('carol 收件箱同时有两条邀请', 2, inbox1.body && inbox1.body.count);
const listA = inbox1.body.invites.filter((item) => item.fromUserId === adminId);
const listB = inbox1.body.invites.filter((item) => item.fromUserId === bobId);
eq('管理员发出的那条在', 1, listA.length);
eq('鲍勃发出的那条在', 1, listB.length);
eq('carol 看到两条的日历 id 都是 work', 'work', listA[0] && listA[0].calendarId);

// —— C1：历史邀请里的未知 role ——
const inboxDir = path.join(app.store.root, '.invites', carolId);
fs.mkdirSync(inboxDir, { recursive: true });
const legacy = {
  id: 'legacy-unknown', kind: 'calendar', calendarId: 'work', calendarName: '团队工作',
  fromUserId: adminId, fromName: '管理员', role: 'boss', status: 'pending', createdAt: new Date().toISOString(),
};
fs.writeFileSync(path.join(inboxDir, 'legacy-unknown.json'), JSON.stringify(legacy, null, 2), 'utf8');

const inbox2 = await raw('/api/v1/shares/invites', { cookie: carol.cookie });
eq('未知 role 的邀请仍能列出 → 200', 200, inbox2.status);
eq('收件箱 3 条', 3, inbox2.body && inbox2.body.count);
const legacyItem = (inbox2.body.invites || []).find((item) => item.id === 'legacy-unknown');
eq('未知 role 按只读展示', 'read', legacyItem && legacyItem.role);

const ownerList = await raw('/api/v1/calendars/work/shares', { cookie: admin.cookie });
eq('发起人待确认列表不因未知 role 报错 → 200', 200, ownerList.status);
const pendingLegacy = (ownerList.body.pending || []).find((item) => item.inviteId === 'legacy-unknown');
eq('发起人列表里未知 role 也按只读', 'read', pendingLegacy && pendingLegacy.role);

const acceptLegacy = await raw('/api/v1/shares/invites/legacy-unknown/accept', {
  method: 'POST', cookie: carol.cookie, csrf: carol.csrf, body: {},
});
eq('接受未知 role 邀请 → 200（不再写完 meta 再 400）', 200, acceptLegacy.status);
eq('接受响应的 role 按只读', 'read', acceptLegacy.body && acceptLegacy.body.role);

const ownerList2 = await raw('/api/v1/calendars/work/shares', { cookie: admin.cookie });
const carolShare = (ownerList2.body.shares || []).find((item) => item.uid === carolId);
eq('carol 成为成员，权限只读', 'read', carolShare && carolShare.role);
const pendingAfterAccept = (ownerList2.body.pending || []).find((item) => item.inviteId === 'legacy-unknown');
ok('接受后待确认列表不再有该邀请', !pendingAfterAccept);

// 发起人把权限改成读写
const patch = await raw(`/api/v1/calendars/work/shares/${carolId}`, {
  method: 'PATCH', cookie: admin.cookie, csrf: admin.csrf, body: { role: 'write' },
});
eq('发起人改权限为读写 → 200', 200, patch.status);

// —— H6：成员主动退出 ——
const leave = await raw(`/api/v1/calendars/work/shares/${carolId}`, {
  method: 'DELETE', cookie: carol.cookie, csrf: carol.csrf,
});
eq('carol 主动退出 → 200', 200, leave.status);
eq('响应 left=true', true, leave.body && leave.body.left);
const ownerList3 = await raw('/api/v1/calendars/work/shares', { cookie: admin.cookie });
ok('退出后发起人名单里没有 carol', !(ownerList3.body.shares || []).some((item) => item.uid === carolId));
const carolCals = await raw('/api/v1/calendars', { cookie: carol.cookie });
const carolWork = (carolCals.body.calendars || []).filter((item) => item.id === 'work');
eq('退出后 carol 看不到 A 的 work 日历', 0, carolWork.length);
const leaveAgain = await raw(`/api/v1/calendars/work/shares/${carolId}`, {
  method: 'DELETE', cookie: carol.cookie, csrf: carol.csrf,
});
eq('已不是成员再退出 → 404', 404, leaveAgain.status);

// —— G9：发起人不能退出自己 ——
const ownerLeave = await raw(`/api/v1/calendars/work/shares/${adminId}`, {
  method: 'DELETE', cookie: admin.cookie, csrf: admin.csrf,
});
eq('发起人退出自己 → 409', 409, ownerLeave.status);
eq('错误码 owner_cannot_leave', 'owner_cannot_leave', ownerLeave.body && ownerLeave.body.code);

// —— H5：不能邀请自己；已被接受的邀请不可重复；被拒后可重邀；可撤回 ——
const selfInv = await raw('/api/v1/calendars/work/shares', {
  method: 'POST', cookie: admin.cookie, csrf: admin.csrf, body: { toUserId: adminId, role: 'write' },
});
eq('邀请自己 → 400 invalid_user', 'invalid_user', selfInv.body && selfInv.body.code);

// carol 接受 B 的邀请
const acceptB = await raw(`/api/v1/shares/invites/${idB}/accept`, {
  method: 'POST', cookie: carol.cookie, csrf: carol.csrf, body: {},
});
eq('carol 接受 B 的邀请 → 200', 200, acceptB.status);
const already = await raw('/api/v1/calendars/work/shares', {
  method: 'POST', cookie: bob.cookie, csrf: bob.csrf, body: { toUserId: carolId, role: 'read' },
});
eq('已是成员的重复邀请 → 409 already_shared', 'already_shared', already.body && already.body.code);

// carol 从 B 的日历退出；B 重新邀请后被拒；再重邀成功
const leaveB = await raw(`/api/v1/calendars/work/shares/${carolId}`, {
  method: 'DELETE', cookie: carol.cookie, csrf: carol.csrf,
});
eq('carol 退出 B 的日历 → 200', 200, leaveB.status);
const invB2 = await raw('/api/v1/calendars/work/shares', {
  method: 'POST', cookie: bob.cookie, csrf: bob.csrf, body: { toUserId: carolId, role: 'read' },
});
eq('退出后 B 重新邀请 → 201', 201, invB2.status);
const idB2 = invB2.body && invB2.body.invite && invB2.body.invite.id;
const rejectB2 = await raw(`/api/v1/shares/invites/${idB2}/reject`, {
  method: 'POST', cookie: carol.cookie, csrf: carol.csrf, body: {},
});
eq('carol 拒绝 → 200', 200, rejectB2.status);
const carolInbox3 = await raw('/api/v1/shares/invites', { cookie: carol.cookie });
ok('拒绝后 carol 收件箱里没有这条', !(carolInbox3.body.invites || []).some((item) => item.id === idB2));
const invB3 = await raw('/api/v1/calendars/work/shares', {
  method: 'POST', cookie: bob.cookie, csrf: bob.csrf, body: { toUserId: carolId, role: 'read' },
});
eq('被拒后可以重新邀请 → 201', 201, invB3.status);
const idB3 = invB3.body && invB3.body.invite && invB3.body.invite.id;
const revokeB3 = await raw(`/api/v1/shares/invites/${idB3}`, {
  method: 'DELETE', cookie: bob.cookie, csrf: bob.csrf,
});
eq('发起人撤回待确认邀请 → 200', 200, revokeB3.status);
eq('撤回响应 revoked=true', true, revokeB3.body && revokeB3.body.revoked);
const carolInbox4 = await raw('/api/v1/shares/invites', { cookie: carol.cookie });
ok('撤回后 carol 收件箱里没有这条', !(carolInbox4.body.invites || []).some((item) => item.id === idB3));

// —— B6 / H8：订阅日历与任务日历不能共享 ——
const subCal = await runWithContext({ userId: adminId }, () => app.store.createCalendar('sub-a', {
  displayName: '订阅日程',
}));
await runWithContext({ userId: adminId }, () => app.store.mutateCalendarMeta('sub-a', adminId, (current) => ({
  ...current, subscriptionUrl: 'https://example.com/cal.ics', davAccess: 'ro',
})));
ok('A 建订阅日历', subCal);
const subInv = await raw('/api/v1/calendars/sub-a/shares', {
  method: 'POST', cookie: admin.cookie, csrf: admin.csrf, body: { toUserId: carolId, role: 'read' },
});
eq('订阅日历邀请 → 400', 400, subInv.status);
eq('订阅日历错误码 calendar_not_shareable', 'calendar_not_shareable', subInv.body && subInv.body.code);

const todoCal = await runWithContext({ userId: adminId }, () => app.store.createCalendar('todo113', {
  displayName: '任务清单', type: 'vtodo',
}));
ok('A 建任务日历', todoCal);
const todoInv = await raw('/api/v1/calendars/todo113/shares', {
  method: 'POST', cookie: admin.cookie, csrf: admin.csrf, body: { toUserId: carolId, role: 'read' },
});
eq('任务日历邀请 → 400', 400, todoInv.status);
eq('任务日历错误码 calendar_not_shareable', 'calendar_not_shareable', todoInv.body && todoInv.body.code);

// 历史邀请落在订阅日历上：接受时拒绝并删除邀请
const subInviteDir = path.join(app.store.root, '.invites', carolId);
fs.mkdirSync(subInviteDir, { recursive: true });
const subInvite = {
  id: 'legacy-sub', kind: 'calendar', calendarId: 'sub-a', calendarName: '订阅日程',
  fromUserId: adminId, fromName: '管理员', role: 'read', status: 'pending', createdAt: new Date().toISOString(),
};
fs.writeFileSync(path.join(subInviteDir, 'legacy-sub.json'), JSON.stringify(subInvite, null, 2), 'utf8');
const acceptSub = await raw('/api/v1/shares/invites/legacy-sub/accept', {
  method: 'POST', cookie: carol.cookie, csrf: carol.csrf, body: {},
});
eq('订阅日历的历史邀请接受 → 400', 400, acceptSub.status);
eq('历史订阅邀请错误码 calendar_not_shareable', 'calendar_not_shareable', acceptSub.body && acceptSub.body.code);

console.log(`SUMMARY checks=${failures === 0 ? 'all' : 'with-failures'} failed=${failures}`);
console.log(`SUMMARY_FAILED=${failures}`);
await new Promise((resolve) => server.close(resolve));
process.exit(failures === 0 ? 0 : 1);
